#!/usr/bin/env python3
"""Build a memory-saving overlay farm over a base farm, in one command (re-run it on any later base farm).

  python3 -B memory_farm.py --base <farm> --out <NEW farm> --store <dir> --astcio <tools/astcio> --policy <policy.json>
                            [--theatres temperate snow ...] [--maps XMP27T8 ...] [--steps library vehicles effects terrain]
                            [--compact-below 0.8] [--encode-only]

Nothing in the base farm is written: the new farm is a tree of real directories (only where something changes) whose
files are absolute symlinks to the base farm's resolved files, plus the new manifests. Encoded and padded files live in
--store, named by the content hash of their source, so a rebuild on a later base farm encodes only what changed.

Per library theatre: (1) compaction (library_repack.repack --compact-below: sparse pages rewritten as one tight page,
exact); (2) pages whose HD size is not a multiple of the 4x4 block are padded with transparent texels at the right and
bottom (every plane: indexed, colour, paint, material, windows; sizes in library.json/normals.json follow; frame rects
and UVs in texels are unchanged); (3) an ASTC 4x4 HDTC variant of every drawn HD colour page except cell art (ore,
overlays, smudges, trees: their colour is graded at load by sidecars of other tools). Vehicle projection parts are
padded the same way and get colour variants (index.json compressedTextures). HD effect pages get level-0-only variants
(effects-hd.json pages[i].compressed). Whole-map terrain images get variants padded to the block size inside the
HDTC only (materials.json terrainMapCompressed[file] with the padded width/height; the PNG and manifest stay).

Every variant is measured against its source at 1:1 (astc_hdtc.measure_pair). --policy decides per class whether
variants are recorded at all and the per-page gate (thresholds on the figures); a page that fails keeps its PNG only.
Quality records: <store>/quality.json; the build record: <out>/memory-farm.json.
"""
from __future__ import annotations
import argparse, hashlib, json, math, os, shutil, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
from PIL import Image
import astc_hdtc
import bc4
from library_repack import repack, write_new

Image.MAX_IMAGE_PIXELS = None
CELL_KINDS = ('overlay', 'smudge', 'tree')


def content_key(path: Path) -> str:
    h = hashlib.sha1()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 22), b''): h.update(chunk)
    return h.hexdigest()[:20]


def link_tree(src: Path, dst: Path):
    """dst: a real directory whose entries are absolute symlinks to src's resolved entries (subdirectories too)."""
    dst.mkdir()
    for item in sorted(src.iterdir()):
        (dst / item.name).symlink_to(os.path.realpath(item))


def realise(out: Path, rel: str) -> Path:
    """Turn out/rel (a symlinked directory) into a real directory of links, parents first."""
    path = out
    for part in Path(rel).parts:
        path = path / part
        if path.is_symlink():
            target = Path(os.path.realpath(path)); path.unlink(); link_tree(target, path)
    return path


def write_json(path: Path, value):
    # Only ever a manifest of the new farm: a symlink into the base (replaced, never followed) or a file this build wrote.
    if path.exists() and not path.is_symlink(): path.unlink()
    write_new(path, (json.dumps(value, separators=(',', ':')) + '\n').encode())


class Store:
    def __init__(self, root: Path, astcio: Path):
        self.root = root; root.mkdir(parents=True, exist_ok=True); self.astcio = astcio
        self.qpath = root / 'quality.json'
        self.quality = json.loads(self.qpath.read_text()) if self.qpath.exists() else {}
        self.encoded = 0

    def save(self):
        tmp = self.qpath.with_name('quality.json.part'); tmp.write_text(json.dumps(self.quality, indent=0)); tmp.rename(self.qpath)

    def encode(self, png: Path, mips: str, measure: dict, label: str, pad_to=None) -> tuple[Path, dict]:
        key = f"{content_key(png)}-{mips}" + (f"-pad{pad_to[0]}x{pad_to[1]}" if pad_to else '')
        out = self.root / f'{key}.astc4x4.hdtc'
        if out.exists() and key in self.quality: return out, self.quality[key]
        t = time.monotonic()
        figures = astc_hdtc.write_hdtc(self.astcio, png, out, mips, measure=measure, pad_to=pad_to)
        self.quality[key] = {**figures, 'label': label, 'source': os.path.realpath(png), 'mips': mips,
                             'seconds': round(time.monotonic() - t, 1), 'bytes': out.stat().st_size}
        self.encoded += 1; self.save()
        print(f'  encoded {label}: {png.name} {figures["psnr_visible"]} dB ssim {figures["ssim_luma"]} p999 {figures["err_p999"]} ({self.quality[key]["seconds"]} s)', flush=True)
        return out, self.quality[key]

    def encode_bc4(self, png: Path, label: str) -> tuple[Path, dict]:
        """BC4 HDTC of a single-channel mask (house paint), mip levels as the GPU makes them for R8."""
        key = f'{content_key(png)}-bc4'
        out = self.root / f'{key}.bc4.hdtc'
        if out.exists() and key in self.quality: return out, self.quality[key]
        t = time.monotonic()
        figures = bc4.write_hdtc(png, out)
        self.quality[key] = {**figures, 'label': label, 'source': os.path.realpath(png), 'codec': 'bc4',
                             'seconds': round(time.monotonic() - t, 1), 'bytes': out.stat().st_size}
        self.encoded += 1; self.save()
        print(f'  bc4 {label}: {png.name} {figures["psnr"]} dB max {figures["err_max"]} zero flips {figures["zero_flips"]} ({self.quality[key]["seconds"]} s)', flush=True)
        return out, self.quality[key]

    def grey(self, colour: Path, paint: Path, hdtc: Path, label: str) -> dict:
        """Grey-decision fit of a compressed colour page against its PNG (astc_hdtc.grey_decisions), cached."""
        key = f'grey-{content_key(hdtc)}-{content_key(paint)}'
        if key in self.quality: return self.quality[key]
        with Image.open(colour) as im: src = np.asarray(im.convert('RGBA'))
        with Image.open(paint) as im: pm = np.asarray(im.convert('L'))
        dec = astc_hdtc.decode_level0(self.astcio, hdtc)[:src.shape[0], :src.shape[1]]
        fig = astc_hdtc.grey_decisions(src, pm, dec)
        del src, pm, dec
        self.quality[key] = {**fig, 'label': label, 'source': os.path.realpath(colour)}
        self.save()
        print(f'  grey {label}: painted {fig["painted"]} non-grey {fig["nongrey_painted"]} tolerance {fig["tolerance"]:.5f} mismatches {fig["mismatches"]} (exact test {fig["mismatches_exact_test"]})', flush=True)
        return self.quality[key]

    def grey_mask(self, colour: Path, label: str) -> tuple[Path, dict]:
        """BC4 HDTC of the colour PNG's non-grey texels (255 where any channel differs), see HdAtlasRef greyMask."""
        key = f'{content_key(colour)}-greymask'
        out = self.root / f'{key}.bc4.hdtc'
        if out.exists() and key in self.quality: return out, self.quality[key]
        with Image.open(colour) as im: rgba = np.asarray(im.convert('RGBA'))
        mask = np.zeros(rgba.shape[:2], np.uint8)
        for y in range(0, rgba.shape[0], 1024):
            s = rgba[y:y + 1024, :, :3].astype(np.int16)
            mask[y:y + 1024] = ((s[..., 0] != s[..., 1]) | (s[..., 1] != s[..., 2])) * 255
        del rgba
        figures = bc4.write_hdtc_array(mask, out)
        self.quality[key] = {**figures, 'label': label, 'source': os.path.realpath(colour), 'codec': 'bc4 grey mask',
                             'nongrey_texels': int((mask > 0).sum()), 'bytes': out.stat().st_size}
        self.encoded += 1; self.save()
        print(f'  grey mask {label}: {colour.name} non-grey {self.quality[key]["nongrey_texels"]} max err {figures["err_max"]} zero flips {figures["zero_flips"]}', flush=True)
        return out, self.quality[key]

    def padded(self, png: Path, size) -> Path:
        key = f'pad-{content_key(png)}-{size[0]}x{size[1]}.png'
        out = self.root / key
        if out.exists(): return out
        with Image.open(png) as im:
            im.load()
            canvas = Image.new(im.mode, tuple(size))
            if im.mode == 'P': canvas.putpalette(im.getpalette())
            if 'transparency' in im.info: canvas.info['transparency'] = im.info['transparency']
            canvas.paste(im, (0, 0))
        part = out.with_name(out.name + '.part')
        with part.open('wb') as f: canvas.save(f, format='PNG', compress_level=1)
        part.rename(out)
        return out


def ours(store: 'Store', path: Path) -> bool:
    """Whether a farm file was made by this tool (it resolves into the store)."""
    return os.path.realpath(path).startswith(str(store.root) + os.sep)


def drop_ours(store: 'Store', directory: Path, variants):
    """--regate: the variants this tool recorded on an earlier pass are decided again; others (a base farm's) stay."""
    return [v for v in variants or [] if not ours(store, directory / v['file'])]


class Policy:
    """{"classes": {"<class>": {"enabled": bool, "gate": {"psnr_visible": min, "ssim_luma": min, "err_p999": max, ...}}},
    "default": {...}}: a class not named takes "default"."""

    def __init__(self, value: dict):
        self.value = value

    def rule(self, cls: str) -> dict:
        return self.value.get('classes', {}).get(cls) or self.value.get('default') or {'enabled': False}

    def passes(self, cls: str, fig: dict) -> bool:
        rule = self.rule(cls)
        if not rule.get('enabled'): return False
        for k, limit in (rule.get('gate') or {}).items():
            if k.startswith('max_'):
                if fig.get(k[4:], 0) > limit: return False
            elif fig.get(k, -1) < limit: return False
        return True


def link_variant(directory: Path, name: str, target: Path):
    path = directory / name
    if path.is_symlink() or path.exists(): path.unlink()
    path.symlink_to(target)


# ---------------------------------------------------------------- library
def page_classes(library) -> dict:
    """page -> class name: 'library <scale>x <dominant owner kind>' or 'cell art' (excluded)."""
    kind_of = {}
    for t, spec in library['types'].items():
        b = spec.get('building') or {}
        k = spec.get('kind') or 'other'
        for sid in [spec.get('sprite'), spec.get('deployingAnim'), b.get('bib'), b.get('buildup')]:
            if sid: kind_of.setdefault(sid, 'building' if k == 'building' else k)
        for l in b.get('layers', []):
            for sid in (l.get('sprite'), l.get('damagedSprite')):
                if sid: kind_of.setdefault(sid, 'building anim')
    area = {}
    for sid, s in library['sprites'].items():
        kind = 'cell' if sid.split(':')[0] in CELL_KINDS else kind_of.get(sid, 'anim/other')
        for field in ('frames', 'shadows'):
            for f in s.get(field) or []:
                if f['rect'][2] and f['rect'][3]:
                    area.setdefault(f.get('page', 0), {}).setdefault(kind, 0)
                    area[f.get('page', 0)][kind] += f['rect'][2] * f['rect'][3]
    H = library['spriteAtlasesHd']
    out = {}
    for p, kinds in area.items():
        if 'cell' in kinds: out[p] = 'cell art'; continue
        dom = max(kinds, key=kinds.get)
        scale = (H[p] or {}).get('scale', 0) if p < len(H) else 0
        out[p] = f'library {scale}x {dom}'
    return out


def block_multiple(scale: int) -> int:
    return 4 // math.gcd(4, max(1, scale))


def library_theatre(base: Path, out: Path, theatre: str, store: Store, policy: Policy, compact_below: float, record: dict,
                    regate: bool = False):
    src = Path(os.path.realpath(base / '_library' / theatre))
    lib_root = realise(out, '_library')
    dst = lib_root / theatre
    if dst.is_symlink(): dst.unlink()
    if dst.exists(): raise ValueError(f'{dst} exists: the output farm must be new')
    link_tree(src, dst)
    rec = record.setdefault('library', {}).setdefault(theatre, {})
    if compact_below:
        rec['compaction'] = repack(src, dst, compact_below=compact_below)
    L = json.loads((dst / 'library.json').read_text())
    N = json.loads((dst / 'normals.json').read_text()) if (dst / 'normals.json').exists() else {'version': 1, 'pages': {}}
    W = json.loads((dst / 'windows.json').read_text()) if (dst / 'windows.json').exists() else None
    if regate:
        for hd in L['spriteAtlasesHd']:
            if not hd or not hd.get('compressed'): continue
            for k in ('color', 'remap', 'greyMask'):
                kept_variants = drop_ours(store, dst, hd['compressed'].get(k))
                if kept_variants: hd['compressed'][k] = kept_variants
                else: hd['compressed'].pop(k, None)
            if not hd['compressed']: hd.pop('compressed')
            if not (hd.get('compressed') or {}).get('color'): hd.pop('greyTolerance', None)
    split_cell_frames(dst, L, N, W, rec)
    classes = page_classes(L)
    A, H = L['spriteAtlases'], L['spriteAtlasesHd']
    padded, encoded, recorded, kept = [], 0, collections_counter(), collections_counter()
    paint_cls = 'library paint (BC4)'
    for p in sorted(classes):
        cls = classes[p]
        hd = H[p] if p < len(H) else None
        if not hd or cls == 'cell art': continue
        page_rec = rec.setdefault('pages', {}).setdefault(str(p), {'class': cls})
        existing = (hd.get('compressed') or {}).get('color')
        if existing:
            # A variant the base farm already has (the infantry pages): kept; its grey test tolerance is fitted too.
            kept['already compressed'] += 1
            fmt = existing[0]
            if fmt.get('format') == 'astc4x4':
                g = store.grey(dst / hd['file'], dst / hd['remap'], dst / fmt['file'], f'{theatre} page {p} {cls} (base variant)')
                page_rec['grey'] = g
                if g['mismatches'] <= policy.value.get('max_grey_mismatch_rate', 0) * max(1, g['painted']):
                    hd['greyTolerance'] = g['tolerance']
                elif policy.value.get('grey_mask') and not (hd.get('compressed') or {}).get('greyMask'):
                    add_grey_mask(dst, hd, store, f'{theatre} page {p} {cls}', page_rec)
        elif not policy.rule(cls).get('enabled'):
            kept[cls + ' (class kept uncompressed)'] += 1
        else:
            if hd['width'] % 4 or hd['height'] % 4:
                pad_page(dst, L, N, W, p, store); padded.append(p); hd = H[p]
            target, fig = store.encode(dst / hd['file'], 'srgb', {}, f'{theatre} page {p} {cls}')
            encoded += 1
            ok = policy.passes(cls, fig)
            masked = False
            if ok:
                g = store.grey(dst / hd['file'], dst / hd['remap'], target, f'{theatre} page {p} {cls}')
                page_rec['grey'] = g
                if g['mismatches'] > policy.value.get('max_grey_mismatch_rate', 0) * max(1, g['painted']):
                    # A tolerance does not reproduce the PNG's decisions: the mask carries them (exact), else PNG.
                    ok = masked = bool(policy.value.get('grey_mask'))
            if ok:
                name = Path(hd['file']).stem + '.astc4x4.hdtc'
                link_variant(dst, name, target)
                hd.setdefault('compressed', {})['color'] = [{'file': name, 'format': 'astc4x4'}]
                if masked: add_grey_mask(dst, hd, store, f'{theatre} page {p} {cls}', page_rec)
                else: hd['greyTolerance'] = page_rec['grey']['tolerance']
                recorded[cls + (' (with grey mask)' if masked else '')] += 1
            else:
                kept[cls + (' (page failed the gate)' if not page_rec.get('grey') else ' (grey decisions differ)')] += 1
            page_rec.update({'file': hd['file'], 'quality': fig, 'recorded': ok})
        # House paint: BC4 whatever the colour page is (an exact zero test, bounded error elsewhere).
        if policy.rule(paint_cls).get('enabled') and not (hd['width'] % 4 or hd['height'] % 4) and not (hd.get('compressed') or {}).get('remap'):
            target, fig = store.encode_bc4(dst / hd['remap'], f'{theatre} page {p} {paint_cls}')
            ok = policy.passes(paint_cls, fig)
            if ok:
                name = Path(hd['remap']).stem + '.bc4.hdtc'
                link_variant(dst, name, target)
                hd.setdefault('compressed', {})['remap'] = [{'file': name, 'format': 'bc4'}]
                recorded[paint_cls] += 1
            else:
                kept[paint_cls + ' (page failed the gate)'] += 1
            page_rec['paint'] = {'quality': fig, 'recorded': ok}
    write_json(dst / 'library.json', L)
    write_json(dst / 'normals.json', N)
    if W is not None: write_json(dst / 'windows.json', W)
    rec.update({'padded_pages': padded, 'encoded': encoded, 'recorded_by_class': dict(recorded), 'kept_by_reason': dict(kept)})


def cell_sprite(sid: str) -> bool:
    return sid.split(':')[0] in CELL_KINDS


def sprite_pages(L, spec) -> set:
    from library_repack import sprite_ids
    return {f.get('page', 0) for sid in sprite_ids(spec) if sid for field in ('frames', 'shadows')
            for f in L['sprites'].get(sid, {}).get(field, []) if f['rect'][2] and f['rect'][3]}


def split_cell_frames(dst: Path, L, N, W, record: dict, majority: float = 0.5):
    """Move the cell-art frames (ore, overlays, smudges, trees) of pages that mostly hold other art onto new pages.

    Cell art stays uncompressed (see the module notes), so a page with a few overlay frames among building art kept
    the whole page as RGBA8. Their frames (with 4 px of source gutter, every plane, mip phase kept) go to shared new
    pages, one group per HD scale / material density / window density / paint grade; the old page keeps its pixels
    (no longer drawn by cell sprites) and becomes an ordinary page. Exact transfer, verified byte by byte."""
    from library_repack import aligned_pack, MIP_ALIGN
    A, H = L['spriteAtlases'], L['spriteAtlasesHd']
    area, cell_area = {}, {}
    for sid, s in L['sprites'].items():
        for field in ('frames', 'shadows'):
            for f in s.get(field) or []:
                if f['rect'][2] and f['rect'][3]:
                    p = f.get('page', 0); a = f['rect'][2] * f['rect'][3]
                    area[p] = area.get(p, 0) + a
                    if cell_sprite(sid): cell_area[p] = cell_area.get(p, 0) + a
    mixed = [p for p, c in cell_area.items() if p < len(H) and H[p] and c < area[p] * (1 - majority)]
    represented = {t: sprite_pages(L, spec) for t, spec in L['types'].items()}
    def mat_of(p):
        m = N['pages'].get(str(p)); hd = H[p]
        ok = m and all(m[k] == hd[v] for k, v in [('atlas', 'file'), ('width', 'width'), ('height', 'height'), ('scale', 'scale')])
        return m if ok else None
    groups = {}
    for p in mixed:
        m = mat_of(p); ms = m['materialWidth'] // A[p]['width'] if m else 0
        ws = 0
        if W is not None and str(p) in W.get('pages', {}):
            with Image.open(dst / W['pages'][str(p)]) as im: ws = im.width // A[p]['width']
        groups.setdefault((H[p]['scale'], ms, ws, H[p].get('paintSaturation')), []).append(p)
    moved = []
    for (scale, ms, ws, sat), pages in sorted(groups.items(), key=lambda kv: kv[1]):
        records = []   # (sid, field, index, page, rect)
        for sid, s in L['sprites'].items():
            if not cell_sprite(sid): continue
            for field in ('frames', 'shadows'):
                for i, f in enumerate(s.get(field) or []):
                    if f['rect'][2] and f['rect'][3] and f.get('page', 0) in pages:
                        records.append((sid, field, i, f.get('page', 0), tuple(f['rect'])))
        rects = list(dict.fromkeys((r[3], r[4]) for r in records))
        side = min(4096, 16384 // max(1, scale)) // MIP_ALIGN * MIP_ALIGN
        places, sizes = aligned_pack([r for _, r in rects], 4, side)
        first = len(A)
        planes = [('indexed', 1), ('colour', scale), ('paint', scale)] + ([('material', ms)] if ms else []) + ([('windows', ws)] if ws else [])
        canvases = {}
        for local, (w, h) in enumerate(sizes):
            for key, k in planes:
                mode = 'RGBA' if key in ('colour', 'material', 'windows') else 'L'
                canvases[(local, key)] = Image.new(mode, (w * k, h * k))
        g = 4
        for src_page in pages:   # one source page's planes in memory at a time
            files = {'indexed': A[src_page]['file'], 'colour': H[src_page]['file'], 'paint': H[src_page]['remap']}
            m = mat_of(src_page)
            if ms and m: files['material'] = m['file']
            if ws: files['windows'] = W['pages'][str(src_page)]
            for key, k in planes:
                if key not in files: continue   # a source without that plane leaves zeros: "no data" / no lit windows
                with Image.open(dst / files[key]) as im:
                    im.load()
                    if im.mode == 'P':
                        lut = np.array(im.getpalette()[0::3] + [0] * 256, np.uint8)[:256]
                        im = Image.fromarray(lut[np.asarray(im)], 'L')
                    elif key in ('indexed', 'paint') and im.mode != 'L': raise ValueError(f'{files[key]}: mode {im.mode}')
                    elif key not in ('indexed', 'paint') and im.mode != 'RGBA': im = im.convert('RGBA')
                    for (pg, (x, y, w, h)), (local, px, py) in zip(rects, places):
                        if pg != src_page: continue
                        crop = im.crop(((x - g) * k, (y - g) * k, (x + w + g) * k, (y + h + g) * k))
                        canvas = canvases[(local, key)]
                        canvas.paste(crop, ((px - g) * k, (py - g) * k))
                        if canvas.crop((px * k, py * k, (px + w) * k, (py + h) * k)).tobytes() != im.crop((x * k, y * k, (x + w) * k, (y + h) * k)).tobytes():
                            raise AssertionError('non-lossless cell frame transfer')
        for local, (w, h) in enumerate(sizes):
            page = first + local; names = {}
            for key, k in planes:
                name = f'mem4cell-{page}-{key}.png'
                with (dst / name).open('xb') as f: canvases.pop((local, key)).save(f, format='PNG', compress_level=1)
                names[key] = name
            src_hd = {k: v for k, v in H[pages[0]].items() if k != 'compressed'}
            A.append({'file': names['indexed'], 'width': w, 'height': h})
            H.append({**src_hd, 'file': names['colour'], 'remap': names['paint'], 'width': w * scale, 'height': h * scale})
            if ms:
                m0 = next(mat_of(p) for p in pages if mat_of(p))
                N['pages'][str(page)] = {**{k: v for k, v in m0.items() if k != 'compressed'}, 'file': names['material'], 'atlas': names['colour'],
                                         'width': w * scale, 'height': h * scale, 'materialWidth': w * ms, 'materialHeight': h * ms,
                                         'frames': sum(1 for r in records)}
            if ws: W['pages'][str(page)] = names['windows']
        dest = {key: (first + local, px, py) for key, (local, px, py) in zip(rects, places)}
        for sid, field, i, pg, rect in records:
            np_, x, y = dest[(pg, rect)]
            f = L['sprites'][sid][field][i]; f['page'] = np_; f['rect'] = [x, y, rect[2], rect[3]]
        moved.append({'from_pages': pages, 'new_pages': list(range(first, first + len(sizes))), 'frames': len(records), 'rects': len(rects)})
    # Type page lists follow their sprites; explicit extra dependencies (pages no sprite of the type drew from) stay.
    for t, spec in L['types'].items():
        after = sprite_pages(L, spec)
        spec['atlasPages'] = sorted(after | (set(spec.get('atlasPages', [])) - represented[t]))
    record['cell_split'] = moved
    return moved


def add_grey_mask(dst: Path, hd: dict, store: Store, label: str, page_rec: dict):
    target, fig = store.grey_mask(dst / hd['file'], label)
    if fig['zero_flips'] or fig['err_max']: raise AssertionError(f'{label}: the binary grey mask must code exactly')
    name = Path(hd['file']).stem + '.greymask.bc4.hdtc'
    link_variant(dst, name, target)
    hd.setdefault('compressed', {})['greyMask'] = [{'file': name, 'format': 'bc4'}]
    hd.pop('greyTolerance', None)
    page_rec['grey_mask'] = fig


def collections_counter():
    import collections
    return collections.Counter()


def pad_page(dst: Path, L, N, W, p: int, store: Store):
    """Pad page p's planes to the block multiple; the refs in L/N/W follow (names mem4pad-<page>-<plane>.png)."""
    A, H = L['spriteAtlases'], L['spriteAtlasesHd']
    nat, hd = A[p], H[p]
    m = block_multiple(hd['scale'])
    nw, nh = -(-nat['width'] // m) * m, -(-nat['height'] // m) * m
    def put(plane, file, size):
        target = store.padded(dst / file, size)
        name = f'mem4pad-{p}-{plane}.png'
        link_variant(dst, name, target)
        return name
    mat = N['pages'].get(str(p))
    valid_mat = mat and all(mat[k] == hd[v] for k, v in [('atlas', 'file'), ('width', 'width'), ('height', 'height'), ('scale', 'scale')])
    new_nat = {**nat, 'file': put('indexed', nat['file'], (nw, nh)), 'width': nw, 'height': nh}
    s = hd['scale']
    new_hd = {**hd, 'file': put('colour', hd['file'], (nw * s, nh * s)), 'remap': put('paint', hd['remap'], (nw * s, nh * s)),
              'width': nw * s, 'height': nh * s}
    if valid_mat:
        ms = mat['materialWidth'] // nat['width']
        if (mat['materialWidth'], mat['materialHeight']) != (nat['width'] * ms, nat['height'] * ms):
            raise ValueError(f'page {p}: non-integer material density')
        N['pages'][str(p)] = {**mat, 'file': put('material', mat['file'], (nw * ms, nh * ms)), 'atlas': new_hd['file'],
                              'width': new_hd['width'], 'height': new_hd['height'], 'materialWidth': nw * ms, 'materialHeight': nh * ms}
    elif mat:
        # The loader ignores a material page made for another atlas; it stays as ignored as before.
        pass
    if W is not None and str(p) in W.get('pages', {}):
        with Image.open(dst / W['pages'][str(p)]) as im: ww, wh = im.size
        ws = ww // nat['width']
        if (ww, wh) != (nat['width'] * ws, nat['height'] * ws): raise ValueError(f'page {p}: non-integer window density')
        W['pages'][str(p)] = put('windows', W['pages'][str(p)], (nw * ws, nh * ws))
    A[p], H[p] = new_nat, new_hd


# ---------------------------------------------------------------- vehicle projections
def vehicles(base: Path, out: Path, store: Store, policy: Policy, record: dict, regate: bool = False):
    vp = realise(out, 'vehicles-pages')
    index = json.loads((vp / 'index.json').read_text())
    variants = dict(index.get('compressedTextures') or {})
    if regate:
        for key in list(variants):
            d = (vp / key).parent
            variants[key] = [v for v in variants[key] if not ours(store, d / v['file'])]
            if not variants[key]: del variants[key]
    rec = record.setdefault('vehicles', {'padded_parts': [], 'pages': {}})
    cls = 'vehicle colour'
    for t, file in sorted(index['types'].items()):
        mpath = vp / file; m = json.loads(mpath.read_text()); d = mpath.parent
        rel = os.path.dirname(file); rel = rel + '/' if rel else ''
        changed = False
        for name, part in (m.get('parts') or {}).items():
            if not part: continue
            w, h = part['size']
            if not policy.rule(cls).get('enabled'): continue
            if w % 4 or h % 4:
                size = (-(-w // 4) * 4, -(-h // 4) * 4)
                def put(f):
                    target = store.padded(d / f, size); new = 'mem4pad-' + f
                    link_variant(d, new, target); return new
                part['colour'] = put(part['colour']); part['paint'] = put(part['paint'])
                if part.get('emission'): part['emission']['mask'] = put(part['emission']['mask'])
                if part.get('shadow'): part['shadow']['layers'] = [put(f) for f in part['shadow']['layers']]
                for k in ('variants', 'variantPaint'):
                    if part.get(k): part[k] = {v: put(f) for v, f in part[k].items()}
                if part.get('variantShadows'): part['variantShadows'] = {v: [put(f) for f in fs] for v, fs in part['variantShadows'].items()}
                part['size'] = list(size); changed = True
                rec['padded_parts'].append(f'{t}/{name}')
            for colour in [part['colour'], *(part.get('variants') or {}).values()]:
                target, fig = store.encode(d / colour, 'linear', {'cutout': m.get('cutout', 0.5)}, f'vehicle {t}/{name}')
                key = rel + colour
                ok = policy.passes(cls, fig)
                if ok:
                    vname = Path(colour).stem + '.astc4x4.hdtc'
                    link_variant(d, vname, target)
                    variants[key] = [{'file': vname, 'format': 'astc4x4'}]
                rec['pages'][key] = {'class': cls, 'quality': fig, 'recorded': ok}
        if changed: write_json(mpath, m)
    if variants: index['compressedTextures'] = variants
    write_json(vp / 'index.json', index)


# ---------------------------------------------------------------- effects
def effects(base: Path, out: Path, store: Store, policy: Policy, record: dict, regate: bool = False):
    eh = realise(out, '_library/common/effects-hd')
    lib = json.loads((eh / 'effects-hd.json').read_text())
    if regate:
        for page in lib['pages']:
            kept_variants = drop_ours(store, eh, page.get('compressed'))
            if kept_variants: page['compressed'] = kept_variants
            else: page.pop('compressed', None)
    rec = record.setdefault('effects', {'pages': {}})
    cls = 'effects HD'
    for page in lib['pages']:
        if not policy.rule(cls).get('enabled') or page['width'] % 4 or page['height'] % 4: continue
        target, fig = store.encode(eh / page['file'], 'none', {}, f'effects {page["file"]}')
        ok = policy.passes(cls, fig)
        if ok:
            name = Path(page['file']).stem + '.astc4x4.hdtc'
            link_variant(eh, name, target)
            page['compressed'] = [{'file': name, 'format': 'astc4x4', 'levels': 1}]
        rec['pages'][page['file']] = {'class': cls, 'quality': fig, 'recorded': ok}
    write_json(eh / 'effects-hd.json', lib)


# ---------------------------------------------------------------- terrain maps
def terrain(base: Path, out: Path, maps, store: Store, policy: Policy, record: dict, regate: bool = False):
    rec = record.setdefault('terrain', {})
    cls = 'terrain map'
    for name in maps:
        if not policy.rule(cls).get('enabled'): break
        mapdir = realise(out, name)
        M = json.loads((mapdir / 'manifest.json').read_text())
        tm = M.get('terrainMap')
        if not tm: continue
        mat = json.loads((mapdir / 'materials.json').read_text()) if (mapdir / 'materials.json').exists() else {'version': 1}
        if regate and mat.get('terrainMapCompressed'):
            for f in list(mat['terrainMapCompressed']):
                mat['terrainMapCompressed'][f] = drop_ours(store, mapdir, mat['terrainMapCompressed'][f])
                if not mat['terrainMapCompressed'][f]: del mat['terrainMapCompressed'][f]
            if not mat['terrainMapCompressed']: del mat['terrainMapCompressed']
            write_json(mapdir / 'materials.json', mat)
        file = mat.get('terrainMap', tm['file'])
        w, h = tm['width'], tm['height']
        pad = (-(-w // 4) * 4, -(-h // 4) * 4)
        target, fig = store.encode(mapdir / file, 'srgb', {}, f'terrain {name}', pad_to=pad if pad != (w, h) else None)
        ok = policy.passes(cls, fig)
        if ok:
            vname = Path(file).stem + '.astc4x4.hdtc'
            link_variant(mapdir, vname, target)
            mat.setdefault('terrainMapCompressed', {})[file] = [{'file': vname, 'format': 'astc4x4', 'width': pad[0], 'height': pad[1]}]
            write_json(mapdir / 'materials.json', mat)
        rec[name] = {'class': cls, 'file': file, 'size': [w, h], 'padded': list(pad), 'quality': fig, 'recorded': ok}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--base', type=Path, required=True); ap.add_argument('--out', type=Path, required=True)
    ap.add_argument('--store', type=Path, required=True); ap.add_argument('--astcio', type=Path, required=True)
    ap.add_argument('--policy', type=Path, required=True)
    ap.add_argument('--theatres', nargs='*', default=['temperate', 'snow', 'urban', 'newurban', 'desert', 'lunar'])
    ap.add_argument('--maps', nargs='*', default=[])
    ap.add_argument('--steps', nargs='*', default=['library', 'vehicles', 'effects', 'terrain'])
    ap.add_argument('--compact-below', type=float, default=0.8)
    ap.add_argument('--regate', action='store_true',
                    help='the base is an earlier output of this tool: drop the variants it recorded and decide them again '
                         'under --policy (encodes come from the store); use with --compact-below 0')
    a = ap.parse_args()
    base, out = a.base.absolute(), a.out.absolute()
    if out.exists() or out.is_symlink(): raise ValueError('the output farm must be new (rename an old one aside)')
    policy = Policy(json.loads(a.policy.read_text()))
    store = Store(a.store.absolute(), a.astcio.absolute())
    start = time.monotonic()
    out.mkdir()
    for item in sorted(base.iterdir()):
        (out / item.name).symlink_to(os.path.realpath(item))
    record = {'base': str(base), 'base_resolved': os.path.realpath(base), 'store': str(store.root), 'policy': policy.value,
              'compact_below': a.compact_below, 'regate': a.regate, 'steps': a.steps, 'started': time.strftime('%Y-%m-%dT%H:%M:%S')}
    rec_path = out / 'memory-farm.json'
    def save():
        tmp = out / 'memory-farm.json.part'; tmp.write_text(json.dumps(record, indent=1)); tmp.rename(rec_path)
    try:
        if 'library' in a.steps:
            for t in a.theatres:
                print(f'library {t}', flush=True); library_theatre(base, out, t, store, policy, a.compact_below, record, a.regate); save()
        if 'vehicles' in a.steps: print('vehicles', flush=True); vehicles(base, out, store, policy, record, a.regate); save()
        if 'effects' in a.steps: print('effects', flush=True); effects(base, out, store, policy, record, a.regate); save()
        if 'terrain' in a.steps: print('terrain', flush=True); terrain(base, out, a.maps, store, policy, record, a.regate); save()
        record['status'] = 'complete'
    except BaseException as error:
        record['status'] = f'failed: {error!r}'
        raise
    finally:
        record['seconds'] = round(time.monotonic() - start, 1); record['encoded_this_run'] = store.encoded; save()


if __name__ == '__main__':
    main()
