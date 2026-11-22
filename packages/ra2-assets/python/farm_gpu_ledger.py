#!/usr/bin/env python3
"""Offline GPU texture ledger of an HD farm for one map (no game, no GPU).

  python3 -B farm_gpu_ledger.py <farm dir> <map> --rules <rulesmd.ini> [--theatre temperate] [--out ledger.json]

GPU bytes follow the loaders (packages/hd-renderer): library pages = indexed R8 (no mips) + HD colour RGBA8 and
house-paint R8, both with mips (x4/3) + material RGBA8 with mips (normals.json, when the look wants materials) +
lit-window mask RGBA8 with mips (windows.json). A page's bytes are split over the sprites drawn from it by native
area (frames and shadows); page area no frame covers is 'packing slack'. Categories by what owns a sprite (library
types): building bodies, bibs, build-ups, animation layers (incl. damaged variants), infantry, vehicles (shp),
overlays/ore/walls, trees, smudges, and unowned anims (library effects). Vehicle projections (vehicles-pages),
effect pages, map terrain and UI are listed per file.

Scenes: 'library' = every page of the theatre; 'match3' = every type the three sides can build
(rules TechLevel 0..10 with an Owner) plus what the map places: what a 7-AI three-side match like integrate6 M1
loads within its first minutes (pages are never evicted).
"""
import argparse, collections, json, os, re, struct
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument('farm'); ap.add_argument('map'); ap.add_argument('--theatre', default='temperate')
ap.add_argument('--rules', required=True, help="the game's rules (rulesmd.ini, from the player's own files)")
ap.add_argument('--out')
a = ap.parse_args()
farm = Path(a.farm); lib = farm / '_library' / a.theatre
L = json.loads((lib / 'library.json').read_text())
N = json.loads((lib / 'normals.json').read_text()).get('pages', {}) if (lib / 'normals.json').exists() else {}
W = json.loads((lib / 'windows.json').read_text()).get('pages', {}) if (lib / 'windows.json').exists() else {}
A, H = L['spriteAtlases'], L.get('spriteAtlasesHd') or []
MIP = 4 / 3
MiB = 2 ** 20


def dims(p):
    with open(p, 'rb') as f: h = f.read(24)
    return struct.unpack('>II', h[16:24])


# ---- sprite owners and categories
owner = collections.defaultdict(set); cat_of = {}
def own(s, t, c):
    if not s: return
    owner[s].add(t); cat_of.setdefault(s, c)
for t, spec in L['types'].items():
    kind = spec.get('kind'); b = spec.get('building') or {}
    if kind == 'building':
        own(spec.get('sprite'), t, 'building body'); own(b.get('bib'), t, 'building bib'); own(b.get('buildup'), t, 'building build-up')
        for l in b.get('layers', []):
            own(l.get('sprite'), t, 'building anim layer'); own(l.get('damagedSprite'), t, 'building anim layer')
        own(spec.get('deployingAnim'), t, 'building anim layer')
    elif kind == 'infantry': own(spec.get('sprite'), t, 'infantry'); own(spec.get('deployingAnim'), t, 'infantry')
    else: own(spec.get('sprite'), t, 'vehicle/aircraft shp'); own(spec.get('deployingAnim'), t, 'vehicle/aircraft shp')
for t, o in L.get('overlays', {}).items(): own(o.get('sprite'), t, 'overlays/walls/ore/bridges')
for t, o in L.get('terrains', {}).items(): own(o.get('sprite'), t, 'trees/terrain objects')
for t, o in L.get('smudges', {}).items(): own(o.get('sprite'), t, 'smudges')
for s in L['sprites']:
    if s not in cat_of: cat_of[s] = 'library anims (effects, unowned)' if s.startswith('anim:') else 'unowned ' + s.split(':')[0]

# ---- per page bytes and the native area each sprite covers on it
page_parts = {}
for i, nat in enumerate(A):
    hd = H[i] if i < len(H) else None
    w, h = nat['width'], nat['height']
    parts = {'indexed R8': w * h}
    if hd:
        parts['HD colour RGBA8'] = hd['width'] * hd['height'] * 4 * MIP
        parts['HD paint R8'] = hd['width'] * hd['height'] * MIP
    m = N.get(str(i))
    if m: parts['material RGBA8'] = m['materialWidth'] * m['materialHeight'] * 4 * MIP
    if str(i) in W:
        ww, wh = dims(lib / W[str(i)]); parts['window mask RGBA8'] = ww * wh * 4 * MIP
    page_parts[i] = parts
area = collections.defaultdict(collections.Counter)  # page -> sprite -> native px
# A rectangle is stored once however many frames (of however many sprites) alias it: split it over its users.
rect_users = collections.defaultdict(set)
for sid, s in L['sprites'].items():
    for field in ('frames', 'shadows'):
        for f in s.get(field, []) or []:
            r = f['rect']
            if r[2] and r[3]: rect_users[(f.get('page', 0), tuple(r))].add(sid)
for (p, r), users in rect_users.items():
    for sid in users: area[p][sid] += r[2] * r[3] / len(users)

# ---- scenes
rules = open(a.rules, encoding='latin1').read()
def section(name):
    m = re.search(r'^\[' + re.escape(name) + r'\][^\n]*\n(.*?)(?=^\[|\Z)', rules, re.M | re.S); return m.group(1) if m else ''
def key(sec, k):
    m = re.search(r'^' + k + r'\s*=([^\n;]*)', sec, re.M); return m.group(1).strip() if m else None
buildable = set()
for lst in ('BuildingTypes', 'InfantryTypes', 'VehicleTypes', 'AircraftTypes'):
    for line in section(lst).splitlines():
        if '=' not in line or line.lstrip().startswith(';'): continue
        t = line.split('=', 1)[1].split(';')[0].strip(); sec = section(t)
        try: tl = int(key(sec, 'TechLevel') or -1)
        except ValueError: tl = -1
        if 0 <= tl <= 10 and (key(sec, 'Owner') or ''): buildable.add(t)
        if 0 <= tl <= 10 and (key(sec, 'Owner') or ''):
            for k in ('DeploysInto', 'UndeploysInto'):
                if key(sec, k): buildable.add(key(sec, k))
mapdir = farm / a.map
M = json.loads((mapdir / 'manifest.json').read_text())
placed = {o['type'] for o in M['objects']}
placed_sprites = {o.get('sprite') for o in M['objects'] if o.get('sprite')}


def type_sprites(t):
    spec = L['types'].get(t) or {}; b = spec.get('building') or {}
    return [x for x in [spec.get('sprite'), spec.get('deployingAnim'), b.get('bib'), b.get('buildup')] + [y for l in b.get('layers', []) for y in (l.get('sprite'), l.get('damagedSprite'))] if x]


def sprite_pages(sid):
    out = set()
    for field in ('frames', 'shadows'):
        for f in (L['sprites'].get(sid) or {}).get(field, []) or []:
            if f['rect'][2]: out.add(f.get('page', 0))
    return out


match_types = buildable | placed
wanted_sprites = set(placed_sprites)
match_pages = set()
for t in match_types:
    if t in L['types']:
        match_pages |= set(L['types'][t].get('atlasPages', []))
        for sid in type_sprites(t): wanted_sprites.add(sid); match_pages |= sprite_pages(sid)
for sid in placed_sprites: match_pages |= sprite_pages(sid)


def ledger(pages):
    cats = collections.Counter(); consumers = collections.Counter(); fmt = collections.Counter(); unused = 0
    for p in pages:
        tot = sum(page_parts[p].values())
        for k, v in page_parts[p].items(): fmt[k] += v
        nat = A[p]; cap = nat['width'] * nat['height']
        used = sum(area[p].values())
        for sid, px in area[p].items():
            share = tot * px / cap
            cats[cat_of.get(sid, '?')] += share
            if sid not in wanted_sprites: unused += share
            ow = sorted(owner.get(sid, []))
            label = ow[0] if len(ow) == 1 else (ow[0] + f' (+{len(ow) - 1})' if ow else sid)
            consumers[(label, cat_of.get(sid, '?'))] += share
        cats['packing slack (page area without frames)'] += tot * max(0, cap - used) / cap
    return cats, consumers, fmt, unused


def files_ledger():
    out = []
    vp = farm / 'vehicles-pages'
    if vp.exists():
        for f in sorted(os.listdir(vp)):
            if not f.endswith('.png'): continue
            w, h = dims(vp / f)
            if f.endswith('_paint.png'): b = w * h * MIP; k = 'vehicle paint R8'
            elif '_shadow_' in f: b = w * h * MIP; k = 'vehicle shadow array R8'
            else: b = w * h * 4 * MIP; k = 'vehicle body RGBA8'
            out.append(('vehicles (voxel projections, whole dir)', f.split('_')[0], k, b))
    eh = farm / '_library/common/effects-hd'
    if (eh / 'effects-hd.json').exists():
        for p in json.loads((eh / 'effects-hd.json').read_text())['pages']:
            out.append(('effects HD pages (whole set)', p['file'], 'RGBA8+mips', p['width'] * p['height'] * 4 * MIP))
    el = farm / '_library/common/effects'
    for f in sorted(os.listdir(el)) if el.exists() else []:
        if f.endswith('.png'):
            w, h = dims(el / f); out.append(('effects indexed pages', f, 'R8', w * h))
    tm = M.get('terrainMap')
    mat = json.loads((mapdir / 'materials.json').read_text()) if (mapdir / 'materials.json').exists() else {}
    if tm:
        f = mat.get('terrainMap', tm['file']); w, h = dims(mapdir / f)
        out.append(('terrain', f, 'RGBA8+mips', w * h * 4 * MIP))
        f = mat.get('waterMask', tm.get('waterMask'))
        if f: w, h = dims(mapdir / f); out.append(('terrain', f, 'water mask R8', w * h))
    ta = M['terrainAtlas']; out.append(('terrain', ta['file'], 'RGBA8', ta['width'] * ta['height'] * 4))
    sa = M.get('spriteAtlasHd')
    if sa: out.append(('map sprite page', sa['file'], 'RGBA8+R8 mips', sa['width'] * sa['height'] * 5 * MIP))
    ui = farm / '_ui'
    for dp, _, fs in os.walk(ui, followlinks=True):
        for f in fs:
            if f.endswith('.png'):
                try: w, h = dims(os.path.join(dp, f))
                except Exception: continue
                out.append(('UI (all files, upper bound)', os.path.relpath(os.path.join(dp, f), ui), 'RGBA8', w * h * 4))
    return out


res = {'farm': str(farm), 'map': a.map, 'theatre': a.theatre, 'types_buildable': len(buildable), 'types_placed': len(placed)}
for name, pages in (('library', set(page_parts)), ('match3', match_pages)):
    cats, consumers, fmt, unused = ledger(pages)
    res[name] = {'pages': len(pages), 'MiB': round(sum(cats.values()) / MiB, 1),
                 'categories_MiB': {k: round(v / MiB, 1) for k, v in cats.most_common()},
                 'formats_MiB': {k: round(v / MiB, 1) for k, v in fmt.most_common()},
                 'loaded_not_wanted_MiB': round(unused / MiB, 1),
                 'top_consumers_MiB': [[l, c, round(v / MiB, 1)] for (l, c), v in consumers.most_common(40)]}
files = files_ledger(); fc = collections.Counter(); fitems = collections.Counter()
for c, name, k, b in files: fc[c] += b; fitems[(c, name)] += b
res['files_MiB'] = {k: round(v / MiB, 1) for k, v in fc.most_common()}
res['files_top_MiB'] = [[c, n, round(v / MiB, 1)] for (c, n), v in fitems.most_common(25)]
js = json.dumps(res, indent=1, ensure_ascii=False)
if a.out: Path(a.out).write_text(js)
print(js)
