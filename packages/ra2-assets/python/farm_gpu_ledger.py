#!/usr/bin/env python3
"""Offline GPU texture ledger of an HD farm for one map (no game, no GPU).

  python3 -B farm_gpu_ledger.py <farm dir> <map> --rules <rulesmd.ini> [--theatre T] [--screen 3456x2234]
                                [--out ledger.json] [--md ledger.md]

Bytes follow what each loader in packages/hd-renderer allocates on a device with ASTC (an Apple GPU):
- library pages (live/library.ts): indexed R8, no mips; HD colour RGBA8 and house paint R8 with mips (x4/3), or the
  payload of a recorded compressed variant (spriteAtlasesHd[i].compressed); material RGBA8 with mips (normals.json,
  enhanced look) or its compressed variant; lit-window mask RGBA8 without mips (loadMaskTexture: nearest, no mips).
  A page's bytes are split over the sprites drawn from it by native area (a rectangle aliased by several sprites is
  split between them); page area no frame covers is 'packing slack'.
- vehicle projections (ra2/voxelProjection.ts): colour RGBA8 with mips or its compressed variant (index.json
  compressedTextures), paint RGBA8 with mips (R8 only for singleChannelPaint and house null), emission R8 with mips,
  shadows one 8-layer R8 array with mips, per part and turret variant.
- effects (live/effectArt.ts): indexed pages R8 without mips; HD flipbook pages RGBA8 WITHOUT mips (level 0 is
  sampled explicitly) or the compressed variant.
- map (ra2/cache.ts): whole-map terrain RGBA8 with mips (materials.json terrainMap, else the manifest's) or its
  compressed variant (materials.json terrainMapCompressed[file]); water mask R8; tile atlas RGBA8; map sprite atlas
  RGBA8 + HD pair with mips.
- render attachments: not in the farm. Estimated from track_e_memory's live allocation records (1,225 MiB of
  rgba16float/depth attachments at 3840x2160), scaled by the pixel count of --screen.

Scenes: 'library' = every page of the theatre; 'match3' = every type the three sides can build (rules TechLevel 0..10
with an Owner, plus DeploysInto/UndeploysInto) plus what the map places: an upper bound of what a 7-AI three-side
match loads (pages are never evicted). Vehicle projections count for match3 types only.
"""
from __future__ import annotations
import argparse, collections, json, os, re, struct
from pathlib import Path

MIP = 4 / 3
MiB = 2 ** 20
ATTACH_MIB_4K, ATTACH_PX_4K = 1225.2, 3840 * 2160
# The loaders try formats in this order (compressedTexture.ts loadBlockVariant); an Apple GPU has all of them.
FORMAT_ORDER = ('bc7', 'bc4', 'astc4x4', 'astc6x6', 'bc3')
HDTC_MAGIC = 0x43544448


def png_dims(path: Path):
    with open(path, 'rb') as f:
        head = f.read(24)
    return struct.unpack('>II', head[16:24])


def hdtc_payload(path: Path) -> int | None:
    """GPU bytes of an HDTC file (all its levels), None when absent or not HDTC."""
    try:
        with open(path, 'rb') as f:
            head = f.read(20)
        if len(head) < 20 or struct.unpack('<I', head[:4])[0] != HDTC_MAGIC: return None
        levels = struct.unpack('<5I', head)[4]
        return path.stat().st_size - 20 - 4 * levels
    except OSError:
        return None


def variant_bytes(directory: Path, variants) -> int | None:
    for fmt in FORMAT_ORDER:
        for v in variants or []:
            if v.get('format') == fmt:
                b = hdtc_payload(directory / v['file'])
                if b is not None: return b
    return None


def read_rules(path):
    rules = open(path, encoding='latin1').read()
    sections = {}
    for m in re.finditer(r'^\[([^\]]+)\][^\n]*\n(.*?)(?=^\[|\Z)', rules, re.M | re.S):
        sections.setdefault(m.group(1), m.group(2))
    return sections


def rules_key(sec, k):
    m = re.search(r'^' + k + r'\s*=([^\n;]*)', sec, re.M)
    return m.group(1).strip() if m else None


def buildable_types(sections):
    out = set()
    for lst in ('BuildingTypes', 'InfantryTypes', 'VehicleTypes', 'AircraftTypes'):
        for line in sections.get(lst, '').splitlines():
            if '=' not in line or line.lstrip().startswith(';'): continue
            t = line.split('=', 1)[1].split(';')[0].strip(); sec = sections.get(t, '')
            try: tl = int(rules_key(sec, 'TechLevel') or -1)
            except ValueError: tl = -1
            if 0 <= tl <= 10 and (rules_key(sec, 'Owner') or ''):
                out.add(t)
                for k in ('DeploysInto', 'UndeploysInto'):
                    if rules_key(sec, k): out.add(rules_key(sec, k))
    return out


class Library:
    """Per page plane bytes and the native area each sprite covers on it."""

    def __init__(self, lib: Path):
        self.dir = lib
        self.L = json.loads((lib / 'library.json').read_text())
        self.N = json.loads((lib / 'normals.json').read_text()).get('pages', {}) if (lib / 'normals.json').exists() else {}
        self.W = json.loads((lib / 'windows.json').read_text()).get('pages', {}) if (lib / 'windows.json').exists() else {}
        L = self.L
        A, H = L['spriteAtlases'], L.get('spriteAtlasesHd') or []
        self.planes = {}   # page -> plane -> (bytes, compressed?)
        for i, nat in enumerate(A):
            hd = H[i] if i < len(H) else None
            parts = {'indexed R8': (nat['width'] * nat['height'], False)}
            if hd:
                px = hd['width'] * hd['height']
                c = variant_bytes(lib, (hd.get('compressed') or {}).get('color'))
                parts['HD colour'] = (c, True) if c is not None else (px * 4 * MIP, False)
                c = variant_bytes(lib, (hd.get('compressed') or {}).get('remap'))
                parts['HD paint'] = (c, True) if c is not None else (px * MIP, False)
                # Loaded only with the compressed colour page (cache.ts loadHdAtlas).
                if parts['HD colour'][1]:
                    c = variant_bytes(lib, (hd.get('compressed') or {}).get('greyMask'))
                    if c is not None: parts['grey mask'] = (c, True)
            m = self.N.get(str(i))
            if m:
                c = variant_bytes(lib, m.get('compressed'))
                parts['material'] = (c, True) if c is not None else (m['materialWidth'] * m['materialHeight'] * 4 * MIP, False)
            if str(i) in self.W:
                ww, wh = png_dims(lib / self.W[str(i)]); parts['window mask'] = (ww * wh * 4, False)
            self.planes[i] = parts
        self.owner = collections.defaultdict(set); self.cat = {}
        def own(s, t, c):
            if not s: return
            self.owner[s].add(t); self.cat.setdefault(s, c)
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
            if s not in self.cat: self.cat[s] = 'library anims (effects, unowned)' if s.startswith('anim:') else 'unowned ' + s.split(':')[0]
        self.area = collections.defaultdict(collections.Counter)
        users = collections.defaultdict(set)
        for sid, s in L['sprites'].items():
            for field in ('frames', 'shadows'):
                for f in s.get(field, []) or []:
                    r = f['rect']
                    if r[2] and r[3]: users[(f.get('page', 0), tuple(r))].add(sid)
        for (p, r), us in users.items():
            for sid in us: self.area[p][sid] += r[2] * r[3] / len(us)

    def type_sprites(self, t):
        spec = self.L['types'].get(t) or {}; b = spec.get('building') or {}
        return [x for x in [spec.get('sprite'), spec.get('deployingAnim'), b.get('bib'), b.get('buildup')]
                + [y for l in b.get('layers', []) for y in (l.get('sprite'), l.get('damagedSprite'))] if x]

    def sprite_pages(self, sid):
        out = set()
        for field in ('frames', 'shadows'):
            for f in (self.L['sprites'].get(sid) or {}).get(field, []) or []:
                if f['rect'][2]: out.add(f.get('page', 0))
        return out

    def ledger(self, pages, wanted):
        """(category, plane) -> [bytes, compressed bytes]; consumers; bytes of sprites no wanted type uses."""
        cells = collections.defaultdict(lambda: [0.0, 0.0]); consumers = collections.Counter(); unused = 0.0
        A = self.L['spriteAtlases']
        for p in pages:
            cap = A[p]['width'] * A[p]['height']; used = sum(self.area[p].values())
            for plane, (b, comp) in self.planes[p].items():
                for sid, px in self.area[p].items():
                    share = b * px / cap; c = self.cat.get(sid, '?')
                    cells[(c, plane)][0] += share; cells[(c, plane)][1] += share if comp else 0
                    if sid not in wanted: unused += share
                    ow = sorted(self.owner.get(sid, []))
                    label = ow[0] if len(ow) == 1 else (ow[0] + f' (+{len(ow) - 1})' if ow else sid)
                    consumers[(label, c)] += share
                slack = b * max(0, cap - used) / cap
                cells[('packing slack', plane)][0] += slack; cells[('packing slack', plane)][1] += slack if comp else 0
        return cells, consumers, unused


def vehicle_ledger(farm: Path, types):
    """type -> list of (plane, bytes, compressed?) for the projection pages of the given types (None: all)."""
    vp = farm / 'vehicles-pages'
    if not (vp / 'index.json').exists(): return {}
    index = json.loads((vp / 'index.json').read_text())
    variants = index.get('compressedTextures') or {}
    single = index.get('singleChannelPaint') is True
    out = {}
    for t, file in index['types'].items():
        if types is not None and t not in types: continue
        m = json.loads((vp / file).read_text()); d = (vp / file).parent; rel = os.path.dirname(file)
        rel = rel + '/' if rel else ''
        rows = []
        def parts_of(parts):
            for part in parts.values():
                if not part: continue
                w, h = part['size']
                c = variant_bytes(d, variants.get(rel + part['colour']))
                rows.append(('vehicle colour', c, True) if c is not None else ('vehicle colour', w * h * 4 * MIP, False))
                rows.append(('vehicle paint', w * h * (1 if single and m.get('house') is None else 4) * MIP, False))
                if part.get('emission'): rows.append(('vehicle emission', w * h * MIP, False))
                if part.get('shadow'): rows.append(('vehicle shadow array', 8 * w * h * MIP, False))
                # Turret variants (voxelProjection.ts loadVariants): own colour, optional paint and shadow set.
                for name, file in (part.get('variants') or {}).items():
                    c = variant_bytes(d, variants.get(rel + file))
                    rows.append(('vehicle colour', c, True) if c is not None else ('vehicle colour', w * h * 4 * MIP, False))
                    if (part.get('variantPaint') or {}).get(name):
                        rows.append(('vehicle paint', w * h * (1 if single and m.get('house') is None else 4) * MIP, False))
                    if (part.get('variantShadows') or {}).get(name): rows.append(('vehicle shadow array', 8 * w * h * MIP, False))
        parts_of(m.get('parts') or {})
        out[t] = rows
    return out


def effects_ledger(farm: Path):
    rows = []
    eh = farm / '_library/common/effects-hd'
    if (eh / 'effects-hd.json').exists():
        for p in json.loads((eh / 'effects-hd.json').read_text())['pages']:
            c = variant_bytes(eh, p.get('compressed'))
            rows.append(('effects HD pages', p['file'], c if c is not None else p['width'] * p['height'] * 4, c is not None))
    el = farm / '_library/common/effects'
    for f in sorted(os.listdir(el)) if el.exists() else []:
        if f.endswith('.png'):
            w, h = png_dims(el / f); rows.append(('effects indexed pages', f, w * h, False))
    return rows


def map_ledger(farm: Path, mapname: str):
    mapdir = farm / mapname
    M = json.loads((mapdir / 'manifest.json').read_text())
    mat = json.loads((mapdir / 'materials.json').read_text()) if (mapdir / 'materials.json').exists() else {}
    rows = []
    tm = M.get('terrainMap')
    if tm:
        f = mat.get('terrainMap', tm['file']); w, h = png_dims(mapdir / f)
        c = variant_bytes(mapdir, (mat.get('terrainMapCompressed') or {}).get(f))
        rows.append(('terrain map', f, c if c is not None else w * h * 4 * MIP, c is not None))
        f = mat.get('waterMask', tm.get('waterMask'))
        if f: w, h = png_dims(mapdir / f); rows.append(('terrain masks/atlas', f, w * h, False))
        for k in ('waterDetail', 'waterSurface'):
            if isinstance(mat.get(k), str): w, h = png_dims(mapdir / mat[k]); rows.append(('terrain masks/atlas', mat[k], w * h * 4 * MIP, False))
    ta = M['terrainAtlas']; rows.append(('terrain masks/atlas', ta['file'], ta['width'] * ta['height'] * 5, False))
    sa = M.get('spriteAtlas')
    if sa: rows.append(('map sprite page', sa['file'], sa['width'] * sa['height'] * 4, False))
    sh = M.get('spriteAtlasHd')
    if sh: rows.append(('map sprite page', sh['file'], sh['width'] * sh['height'] * 5 * MIP, False))
    if (mapdir / 'windows.png').exists():
        w, h = png_dims(mapdir / 'windows.png'); rows.append(('map sprite page', 'windows.png', w * h * 4, False))
    return M, rows


def ui_ledger(farm: Path):
    rows = []
    for dp, _, fs in os.walk(farm / '_ui', followlinks=True):
        for f in fs:
            if f.endswith('.png'):
                try: w, h = png_dims(Path(dp) / f)
                except Exception: continue
                rows.append(('UI (all files, upper bound)', os.path.relpath(os.path.join(dp, f), farm / '_ui'), w * h * 4, False))
    return rows


# Summary rows of the baseline table: library (category, plane) cells are grouped into these.
def summary_group(cat, plane):
    if plane == 'material': return 'material planes (all library pages)'
    if plane == 'window mask': return 'lit-window planes'
    if cat == 'packing slack': return 'packing slack (colour/paint/indexed)'
    if cat == 'building anim layer': return 'building animation/layer cards'
    if cat.startswith('building'): return 'building pages (bodies, bibs, build-ups)'
    if cat == 'infantry': return 'infantry'
    if cat in ('overlays/walls/ore/bridges', 'trees/terrain objects', 'smudges'): return 'cell art (ore, overlays, trees, smudges)'
    if cat == 'vehicle/aircraft shp': return 'vehicle/aircraft SHP pages'
    return 'other library sprites (anims, unowned)'


def run(farm: Path, mapname: str, rules: Path, theatre: str | None = None, screen=(3456, 2234)):
    M, map_rows = map_ledger(farm, mapname)
    theatre = theatre or M.get('theater') or 'temperate'
    lib = Library(farm / '_library' / theatre)
    placed = {o['type'] for o in M['objects']}
    placed_sprites = {o.get('sprite') for o in M['objects'] if o.get('sprite')}
    match_types = buildable_types(read_rules(rules)) | placed
    wanted = set(placed_sprites); match_pages = set()
    for t in match_types:
        if t in lib.L['types']:
            match_pages |= set(lib.L['types'][t].get('atlasPages', []))
            for sid in lib.type_sprites(t): wanted.add(sid); match_pages |= lib.sprite_pages(sid)
    for sid in placed_sprites: match_pages |= lib.sprite_pages(sid)
    res = {'farm': str(farm), 'map': mapname, 'theatre': theatre, 'screen': list(screen),
           'types_match3': len(match_types), 'types_placed': len(placed)}
    # 'library': every page a frame is drawn from (a page compaction replaced is listed but never loaded).
    drawn = {p for p, sprites in lib.area.items() if sprites}
    for scene, pages, vtypes in (('library', drawn, None), ('match3', match_pages, match_types)):
        cells, consumers, unused = lib.ledger(pages, wanted)
        groups = collections.defaultdict(lambda: [0.0, 0.0])
        for (c, plane), (b, cb) in cells.items():
            g = groups[summary_group(c, plane)]; g[0] += b; g[1] += cb
        veh = vehicle_ledger(farm, vtypes)
        for t, rows in veh.items():
            for plane, b, comp in rows:
                g = groups['vehicle projection pages']; g[0] += b; g[1] += b if comp else 0
                consumers[(t, 'vehicle projection')] += b
        for c, name, b, comp in effects_ledger(farm) + map_rows + ui_ledger(farm):
            key = 'effects (whole set, upper bound)' if c.startswith('effects') else c
            g = groups[key]; g[0] += b; g[1] += b if comp else 0
            consumers[(name, c)] += b
        attach = ATTACH_MIB_4K * MiB * screen[0] * screen[1] / ATTACH_PX_4K
        groups['render attachments (estimate, track_e live records)'] = [attach, 0.0]
        total = sum(v[0] for v in groups.values())
        res[scene] = {
            'pages': len(pages), 'GiB_total': round(total / 2 ** 30, 2),
            'GiB_textures': round((total - attach) / 2 ** 30, 2),
            'groups_MiB': {k: {'MiB': round(v[0] / MiB, 1), 'compressed_MiB': round(v[1] / MiB, 1)}
                           for k, v in sorted(groups.items(), key=lambda kv: -kv[1][0])},
            'library_cells_MiB': {f'{c} | {p}': [round(b / MiB, 1), round(cb / MiB, 1)] for (c, p), (b, cb) in
                                  sorted(cells.items(), key=lambda kv: -kv[1][0])},
            'loaded_not_wanted_MiB': round(unused / MiB, 1),
            'top_consumers_MiB': [[l, c, round(v / MiB, 1)] for (l, c), v in consumers.most_common(40)],
        }
    return res


def markdown(res, scene='match3', top=30):
    s = res[scene]
    out = [f"### {res['map']} ({res['theatre']}), scene {scene}: {s['GiB_total']} GiB incl. attachments "
           f"({s['GiB_textures']} GiB textures), {s['pages']} library pages", '',
           '| group | MiB | of which compressed |', '|---|---:|---:|']
    for k, v in s['groups_MiB'].items(): out.append(f"| {k} | {v['MiB']:,.0f} | {v['compressed_MiB']:,.0f} |")
    out += ['', f'Top {top} consumers (MiB): ' + ' · '.join(f'{l} ({c}) {v:,.0f}' for l, c, v in s['top_consumers_MiB'][:top]), '']
    return '\n'.join(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('farm', type=Path); ap.add_argument('map'); ap.add_argument('--theatre')
    ap.add_argument('--rules', required=True, type=Path, help="the game's rules (rulesmd.ini, from the player's own files)")
    ap.add_argument('--screen', default='3456x2234', help='canvas size in device px for the attachment estimate')
    ap.add_argument('--out', type=Path); ap.add_argument('--md', type=Path)
    a = ap.parse_args()
    res = run(a.farm, a.map, a.rules, a.theatre, tuple(int(x) for x in a.screen.split('x')))
    js = json.dumps(res, indent=1, ensure_ascii=False)
    if a.out: a.out.write_text(js)
    if a.md: a.md.write_text(markdown(res, 'match3') + '\n' + markdown(res, 'library'))
    print(markdown(res, 'match3'))


if __name__ == '__main__':
    main()
