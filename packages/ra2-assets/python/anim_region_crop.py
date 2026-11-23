"""Region-only building animation cards: find, per animation-layer frame, the part that differs from the body.

Read-only on its inputs. Some building animation layers are stored as whole-building cards per frame (the RICH body
redrawn into every production/door/active frame), although most of a card repeats the body under it. A layer is drawn
at its frame's own rect and offset over the body (LiveView.buildingLayerSprites), so a frame whose rect is shrunk to
the changed region, with its offset moved by the same amount, draws the same picture: outside the region the card's
pixels were opaque and equal to the body in every plane the renderer samples, so compositing them over the body
changed nothing. Depth and push of a layer come from the BODY (attachedLayerDepth, cardPush of the body frame), not
from the layer's own rect, so they do not change either.

A native pixel of a layer frame may be dropped only when, over its whole HD block (scale x scale texels):
  - the layer is fully transparent there (HD alpha 0, indexed 0, no lit window), or
  - for EVERY body picture the layer can be drawn over (every body frame with pixels, and every frame of a delivery
    body replacement, DeployingAnim/RoofDeployingAnim, when the type has one) the layer is opaque (alpha 255) and
    byte-equal to the body in the HD colour, house-paint, indexed (non-zero), material and lit-window planes.
Preconditions per layer sprite, else it is left whole: same palette and remap flag as the body, no layer offset, no
TerrainPalette body, body and layer pages of equal HD scale, equal paint saturation and the same material/window
plane presence and density. The kept region is padded by `pad` native pixels (bilinear and first mip levels; the
repack copies its gutter from the source page) and clipped to the frame.
"""
from __future__ import annotations
import argparse
from collections import defaultdict
import json
from pathlib import Path

import numpy as np
from PIL import Image

LAYER_DELIVERY_KEYS = ('DeployingAnim', 'RoofDeployingAnim')


class Pages:
    """Lazily decoded page planes of one library, as numpy arrays, freed per type by the caller."""

    def __init__(self, lib: Path, library: dict, normals: dict, windows: dict | None):
        self.lib, self.library, self.normals, self.windows = lib, library, normals.get('pages', {}), (windows or {}).get('pages', {})
        self.cache: dict = {}

    def scale(self, page):
        hd = self.library['spriteAtlasesHd'][page]
        return hd['scale'] if hd else 0

    def material_scale(self, page):
        m = self.normals.get(str(page)); hd = self.library['spriteAtlasesHd'][page]
        if not m or not hd or m.get('atlas') != hd['file'] or m.get('width') != hd['width'] or m.get('height') != hd['height']:
            return 0
        return m['materialWidth'] // self.library['spriteAtlases'][page]['width']

    def window_scale(self, page):
        f = self.windows.get(str(page))
        if not f: return 0
        with Image.open(self.lib / f) as im:
            return im.width // self.library['spriteAtlases'][page]['width']

    def plane(self, page, key):
        k = (page, key)
        if k not in self.cache:
            hd = self.library['spriteAtlasesHd'][page]
            file = {'indexed': self.library['spriteAtlases'][page]['file'], 'colour': hd and hd['file'], 'paint': hd and hd['remap'],
                    'material': (self.normals.get(str(page)) or {}).get('file'), 'windows': self.windows.get(str(page))}[key]
            if not file:
                self.cache[k] = None
            else:
                with Image.open(self.lib / file) as im:
                    if key == 'indexed': arr = np.asarray(im if im.mode in ('P', 'L') else im.convert('L'))
                    elif key == 'paint': arr = np.asarray(im.convert('L'))
                    else: arr = np.asarray(im.convert('RGBA'))
                self.cache[k] = arr
        return self.cache[k]

    def clear(self):
        self.cache.clear()


def blocks(arr, x, y, w, h, s):
    """Native rect (x, y, w, h) of a plane at density s, as (h, w, s*s*channels) per native pixel."""
    a = arr[y * s:(y + h) * s, x * s:(x + w) * s]
    c = 1 if a.ndim == 2 else a.shape[2]
    return a.reshape(h, s, w, s, c).transpose(0, 2, 1, 3, 4).reshape(h, w, s * s * c)


def frame_keep(pages: Pages, lf, bodies, planes, mode='exact'):
    """Bool (h, w): native pixels of layer frame `lf` that must stay. `bodies`: frames the layer can be drawn over."""
    lp = lf.get('page', 0); x, y, w, h = lf['rect']
    s = pages.scale(lp)
    col = blocks(pages.plane(lp, 'colour'), x, y, w, h, s)
    alpha = col.reshape(h, w, s * s, 4)[..., 3]
    idx = blocks(pages.plane(lp, 'indexed'), x, y, w, h, 1)[..., 0]
    transparent = (alpha == 0).all(-1) & (idx == 0)
    ws = planes['windows']
    def win(page, px, py, pw, ph):
        # A page without a lit-window mask lights nothing: zeros at the density of the pages that have one.
        arr = pages.plane(page, 'windows')
        return np.zeros((ph, pw, ws * ws * 4), np.uint8) if arr is None else blocks(arr, px, py, pw, ph, ws)
    if ws:
        transparent &= (win(lp, x, y, w, h) == 0).all(-1)
    if mode == 'transparent' or not bodies:
        return ~transparent
    equal_all = np.ones((h, w), bool)
    for bf in bodies:
        bp = bf.get('page', 0); bx, by, bw, bh = bf['rect']
        # Layer pixel (u, v) sits at canvas lf.offset + (u, v); the body pixel there is canvas - bf.offset.
        dx, dy = lf['offset'][0] - bf['offset'][0], lf['offset'][1] - bf['offset'][1]
        u0, v0 = max(0, -dx), max(0, -dy); u1, v1 = min(w, bw - dx), min(h, bh - dy)
        eq = np.zeros((h, w), bool)
        if u1 > u0 and v1 > v0:
            cw, ch = u1 - u0, v1 - v0
            lb = lambda key, sc: blocks(pages.plane(lp, key), x + u0, y + v0, cw, ch, sc)
            bb = lambda key, sc: blocks(pages.plane(bp, key), bx + u0 + dx, by + v0 + dy, cw, ch, sc)
            li = blocks(pages.plane(lp, 'indexed'), x + u0, y + v0, cw, ch, 1)[..., 0]
            bi = blocks(pages.plane(bp, 'indexed'), bx + u0 + dx, by + v0 + dy, cw, ch, 1)[..., 0]
            if mode == 'indexed':
                # Not exact in HD: where the ORIGINAL art repeats the body, the body's own HD picture shows instead.
                eq[v0:v1, u0:u1] = (li == bi) & (li != 0)
                equal_all &= eq
                continue
            lc = lb('colour', s)
            e = (lc == bb('colour', s)).all(-1) & (lc.reshape(ch, cw, s * s, 4)[..., 3] == 255).all(-1)
            e &= (lb('paint', s) == bb('paint', s)).all(-1)
            e &= (li == bi) & (li != 0)
            if planes['material']: e &= (lb('material', planes['material']) == bb('material', planes['material'])).all(-1)
            if ws: e &= (win(lp, x + u0, y + v0, cw, ch) == win(bp, bx + u0 + dx, by + v0 + dy, cw, ch)).all(-1)
            eq[v0:v1, u0:u1] = e
        equal_all &= eq
    return ~(transparent | equal_all)


def compute_crops(lib: Path, pad: int = 2, only_types=None, mode='exact'):
    library = json.loads((lib / 'library.json').read_text())
    normals = json.loads((lib / 'normals.json').read_text()) if (lib / 'normals.json').exists() else {'pages': {}}
    windows = json.loads((lib / 'windows.json').read_text()) if (lib / 'windows.json').exists() else None
    pages = Pages(lib, library, normals, windows)
    sprites = library['sprites']
    keep_by_rect: dict = {}        # (page, rect) -> bool mask (OR over every frame that uses the rect)
    users: dict = defaultdict(set)  # (page, rect) -> {(sid, index)}
    refused: dict = {}
    per_type: dict = {}
    for type_id, spec in sorted(library['types'].items()):
        if only_types and type_id not in only_types: continue
        b = spec.get('building') or {}
        if spec.get('kind') != 'building' or not b.get('layers'): continue
        body = sprites.get(spec.get('sprite') or '')
        if not body: continue
        delivery = [sprites[l['sprite']] for l in b['layers'] if l.get('key') in LAYER_DELIVERY_KEYS and l.get('sprite') in sprites]
        bodies = [f for f in body['frames'] if f['rect'][2] and f['rect'][3]] + [f for d in delivery for f in d['frames'] if f['rect'][2] and f['rect'][3]]
        if not bodies: continue
        body_pages = {f.get('page', 0) for f in bodies}
        seen = set()
        for layer in b['layers']:
            if layer.get('key') in LAYER_DELIVERY_KEYS: continue
            for sid in (layer.get('sprite'), layer.get('damagedSprite')):
                if not sid or sid in seen or sid not in sprites: continue
                seen.add(sid); art = sprites[sid]
                why = None
                if layer.get('offset') or layer.get('yDrawOffset'): why = 'layer offset'
                elif b.get('terrainPalette'): why = 'TerrainPalette body'
                elif art.get('palette') != body.get('palette') or bool(art.get('remap')) != bool(body.get('remap')): why = 'palette/remap differ'
                lpages = {f.get('page', 0) for f in art['frames'] if f['rect'][2] and f['rect'][3]}
                if not why:
                    allp = lpages | body_pages
                    hd = [library['spriteAtlasesHd'][p] for p in allp]
                    if any(h is None for h in hd): why = 'page without HD'
                    elif len({h['scale'] for h in hd}) != 1: why = 'HD scale differs'
                    elif len({h.get('paintSaturation', 1) for h in hd}) != 1: why = 'paint saturation differs'
                    elif len({pages.material_scale(p) for p in allp}) != 1: why = 'material plane differs'
                    elif len({pages.window_scale(p) for p in allp} - {0}) > 1: why = 'window density differs'
                if why:
                    refused[sid] = why; continue
                p0 = next(iter(lpages)) if lpages else None
                planes = {'material': pages.material_scale(p0), 'windows': max(pages.window_scale(p) for p in lpages | body_pages)} if p0 is not None else {}
                for i, f in enumerate(art['frames']):
                    if not (f['rect'][2] and f['rect'][3]): continue
                    k = (f.get('page', 0), tuple(f['rect']))
                    m = frame_keep(pages, f, bodies, planes, mode)
                    keep_by_rect[k] = m if k not in keep_by_rect else (keep_by_rect[k] | m)
                    users[k].add((sid, i))
        pages.clear()
        if seen: per_type[type_id] = sorted(seen)
    # Rects used by sprites that were not analysed (or refused) stay whole.
    analysed = {sid for v in per_type.values() for sid in v} - set(refused)
    for sid, art in sprites.items():
        for field in ('frames', 'shadows'):
            for i, f in enumerate(art.get(field) or []):
                k = (f.get('page', 0), tuple(f['rect']))
                if k in keep_by_rect and (field != 'frames' or sid not in analysed): keep_by_rect.pop(k)
    crops = {}
    for (page, rect), m in keep_by_rect.items():
        x, y, w, h = rect
        if not m.any():
            crops[(page, rect)] = (x, y, 0, 0)
            continue
        ys, xs = np.nonzero(m)
        cx0, cy0 = max(0, xs.min() - pad), max(0, ys.min() - pad)
        cx1, cy1 = min(w, xs.max() + 1 + pad), min(h, ys.max() + 1 + pad)
        if (cx1 - cx0) * (cy1 - cy0) < w * h:
            crops[(page, rect)] = (x + cx0, y + cy0, cx1 - cx0, cy1 - cy0)
    return library, crops, refused, per_type


def apply_crops(library, crops):
    """Shrink every frame on a cropped rect to its crop and move its offset by the same amount (in place)."""
    n = 0
    for art in library['sprites'].values():
        for f in art.get('frames') or []:
            c = crops.get((f.get('page', 0), tuple(f['rect'])))
            if c is None: continue
            x, y = f['rect'][0], f['rect'][1]
            if c[2] == 0:
                f['rect'] = [0, 0, 0, 0]
            else:
                f['offset'] = [f['offset'][0] + c[0] - x, f['offset'][1] + c[1] - y]
                f['rect'] = list(c)
            n += 1
    return n


def native_bytes_per_px(library, normals, page):
    hd = library['spriteAtlasesHd'][page]
    b = 1.0
    if hd: b += hd['scale'] ** 2 * 5 * 4 / 3
    m = (normals.get('pages') or {}).get(str(page))
    if m: b += (m['materialWidth'] // library['spriteAtlases'][page]['width']) ** 2 * 4 * 4 / 3
    return b


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('library', type=Path, help='a prepared theatre library directory (read-only)')
    p.add_argument('--out', type=Path, required=True, help='crop list (JSON) to write')
    p.add_argument('--pad', type=int, default=2)
    p.add_argument('--types', nargs='*')
    p.add_argument('--mode', choices=('exact', 'transparent', 'indexed'), default='exact', help='exact: pixel-identical (default); transparent: only fully transparent margins (also exact); indexed: also where the original art repeats the body (NOT exact in HD: shows the body HD there)')
    a = p.parse_args()
    library, crops, refused, per_type = compute_crops(a.library, a.pad, set(a.types) if a.types else None, a.mode)
    normals = json.loads((a.library / 'normals.json').read_text()) if (a.library / 'normals.json').exists() else {'pages': {}}
    owner = {sid: t for t, sids in per_type.items() for sid in sids}
    users = defaultdict(set)
    for sid, art in library['sprites'].items():
        for f in art.get('frames') or []:
            users[(f.get('page', 0), tuple(f['rect']))].add(sid)
    saved = defaultdict(float); before = defaultdict(float)
    for (page, rect), c in crops.items():
        t = owner.get(min(users[(page, rect)]), '?')
        bpp = native_bytes_per_px(library, normals, page)
        before[t] += rect[2] * rect[3] * bpp; saved[t] += (rect[2] * rect[3] - c[2] * c[3]) * bpp
    out = {'mode': a.mode, 'pad': a.pad, 'crops': [[page, list(rect), list(c)] for (page, rect), c in sorted(crops.items())], 'refused': refused,
           'per_type_MiB': {t: {'cropped_rects_MiB': round(before[t] / 2**20, 1), 'saved_MiB': round(saved[t] / 2**20, 1)} for t in sorted(saved, key=lambda t: -saved[t])},
           'saved_MiB_total': round(sum(saved.values()) / 2**20, 1)}
    a.out.write_text(json.dumps(out, indent=1))
    print(json.dumps({k: v for k, v in out.items() if k != 'crops'}, indent=1)[:6000])


if __name__ == '__main__':
    main()
