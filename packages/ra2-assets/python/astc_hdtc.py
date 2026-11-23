"""Write ASTC 4x4 variants (HDTC v1, full mip chain) of a library's HD colour pages and record them in library.json.

The renderer (hd-renderer compressedTexture.ts) uploads such a variant when the device has texture-compression-astc
and keeps the PNG as the fallback; masks (house paint, indexed pages) are never written here: they stay exact R8.

Encoder: macOS ImageIO through tools/astcio (build it with swiftc; the system codec, nothing downloaded). ImageIO
stores ASTC block rows bottom-up (its first block is the bottom-left one), while the GPU reads the first block as
the top-left one, so every level is encoded from the vertically flipped picture. Mip levels follow WebGPU mipmap
generation of an sRGB texture: 2x2 average in linear light (alpha linear), size floor(n/2).

  python3 astc_hdtc.py --library <farm>/_library/<theatre> --astcio <path to astcio> [--pages 0 5 ...]
The library directory must belong to a NEW farm: library.json there may be a symlink, which is replaced, never
written through.

Other page classes (memory_farm.py) use write_hdtc directly with the mip rule of their loader: 'srgb' (sRGB colour
textures: library colour, terrain map), 'linear' (data or NoColorSpace textures whose mips the GPU averages as stored
values: material pages, vehicle colour), 'none' (a texture sampled at level 0 only: HD effect pages). With `measure`
it also decodes level 0 with the same codec and returns quality figures against the source (measure_pair).
"""
from __future__ import annotations
import argparse, json, math, struct, subprocess, tempfile
from pathlib import Path
import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
MAGIC = 0x43544448


def srgb_to_linear(c):
    c = c / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


SRGB_LUT = srgb_to_linear(np.arange(256, dtype=np.float32)).astype(np.float32)


def linear_to_srgb(c):
    c = np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(np.clip(c, 0, None), 1 / 2.4) - 0.055)
    return np.clip(np.round(c * 255), 0, 255).astype(np.uint8)


def next_level(lin, alpha):
    h, w = lin.shape[:2]; nh, nw = max(1, h // 2), max(1, w // 2)
    if h == 1 or w == 1:
        # Degenerate axis: average along the remaining one only.
        lin = lin[:nh * (2 if h > 1 else 1), :nw * (2 if w > 1 else 1)]; alpha = alpha[:lin.shape[0], :lin.shape[1]]
        fy, fx = (2 if h > 1 else 1), (2 if w > 1 else 1)
    else:
        lin = lin[:nh * 2, :nw * 2]; alpha = alpha[:nh * 2, :nw * 2]; fy = fx = 2
    lin = lin.reshape(nh, fy, nw, fx, 3).mean((1, 3)); alpha = alpha.reshape(nh, fy, nw, fx).mean((1, 3))
    return lin, alpha


def encode_level(astcio, rgba: np.ndarray, tmp: Path, decode: bool = False):
    """ASTC 4x4 payload of one level (block rows top-down); with `decode`, also the codec's own decode of it."""
    src, out = tmp / 'level.tiff', tmp / 'level.astc'
    Image.fromarray(rgba[::-1].copy(), 'RGBA').save(src)
    subprocess.run([str(astcio), 'encode', str(src), str(out), '0x44', '1.0'], check=True, capture_output=True, timeout=1800)
    data = out.read_bytes()
    if len(data) < 16 or struct.unpack('<I', data[:4])[0] != 0x5CA1AB13 or data[4:6] != b'\x04\x04':
        raise ValueError('astcio did not write a 4x4 ASTC file')
    h, w = rgba.shape[:2]
    if len(data) - 16 != math.ceil(w / 4) * math.ceil(h / 4) * 16:
        raise ValueError('unexpected ASTC payload size')
    decoded = None
    if decode:
        png = tmp / 'level-decoded.png'
        subprocess.run([str(astcio), 'decode', str(out), str(png)], check=True, capture_output=True, timeout=1800)
        with Image.open(png) as im:
            # Its reader takes the first block as the top-left one (like the GPU): no flip back.
            decoded = np.asarray(im.convert('RGBA'))
        if decoded.shape != rgba.shape: raise ValueError('decoded level has another size')
        png.unlink()
    return data[16:], decoded


def decode_level0(astcio, hdtc: Path) -> np.ndarray:
    """Level 0 of an ASTC 4x4 HDTC file, decoded by the same codec (RGBA, top row first)."""
    b = hdtc.read_bytes()
    magic, ver, w, h, levels = struct.unpack('<5I', b[:20]); n = struct.unpack('<I', b[20:24])[0]
    head = struct.pack('<I', 0x5CA1AB13) + bytes([4, 4, 1]) + w.to_bytes(3, 'little') + h.to_bytes(3, 'little') + (1).to_bytes(3, 'little')
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / 'l0.astc').write_bytes(head + b[24:24 + n])
        subprocess.run([str(astcio), 'decode', str(Path(d) / 'l0.astc'), str(Path(d) / 'l0.png')], check=True, capture_output=True, timeout=1800)
        with Image.open(Path(d) / 'l0.png') as im: return np.asarray(im.convert('RGBA'))


def grey_decisions(src: np.ndarray, paint: np.ndarray, dec: np.ndarray, rows: int = 512) -> dict:
    """Fit the grey test tolerance of a compressed colour page (ra2/sprites.ts nonGrey) to its PNG's decisions.

    The shader tests max(|r-g|, |g-b|) of the sampled colour, which an sRGB texture returns in linear light, against
    1e-6 (PNG: any difference) or the page's tolerance. Over painted texels (paint > 0, alpha > 0) this returns the
    linear tolerance that makes the most decoded texels decide like their source, and how many still differ."""
    bins = 4096
    grey_hist = np.zeros(bins + 1, np.int64); colour_hist = np.zeros(bins + 1, np.int64)
    for y in range(0, src.shape[0], rows):
        s, c, p = src[y:y + rows], dec[y:y + rows], (paint[y:y + rows] > 0) & (src[y:y + rows, :, 3] > 0)
        ls, lc = SRGB_LUT[s[..., :3]], SRGB_LUT[c[..., :3]]
        spread_s = np.maximum(np.abs(ls[..., 0] - ls[..., 1]), np.abs(ls[..., 1] - ls[..., 2]))
        spread_c = np.maximum(np.abs(lc[..., 0] - lc[..., 1]), np.abs(lc[..., 1] - lc[..., 2]))
        binned = np.minimum(bins, np.ceil(spread_c * bins).astype(np.int64))   # 0 only for an exact grey
        nongrey = spread_s >= 1e-6
        grey_hist += np.bincount(binned[p & ~nongrey], minlength=bins + 1)
        colour_hist += np.bincount(binned[p & nongrey], minlength=bins + 1)
    painted = int(grey_hist.sum() + colour_hist.sum())
    # Tolerance t (bin k: spreads in bins >= k count as non-grey): mismatches = greys at or above k + colours below k.
    greys_at_or_above = np.cumsum(grey_hist[::-1])[::-1]
    colours_below = np.concatenate([[0], np.cumsum(colour_hist)[:-1]])
    cost = greys_at_or_above + colours_below
    cost = np.append(cost, colour_hist.sum())   # k = bins + 1: nothing is non-grey
    # Among equally good tolerances the middle one (furthest from both kinds of texel); a page with no non-grey
    # painted texel never needs the test (tolerance 2: no spread reaches it).
    best = np.flatnonzero(cost == cost.min())
    k = bins + 1 if colour_hist.sum() == 0 else int(best[len(best) // 2])
    exact = int(greys_at_or_above[1] + colour_hist[0])   # the PNG's own test on the decoded colour
    return {'painted': painted, 'nongrey_painted': int(colour_hist.sum()),
            'tolerance': 2.0 if k > bins else max(1e-6, (k - 0.5) / bins), 'mismatches': int(cost[k]),
            'mismatches_exact_test': exact}


def levels_of(rgba: np.ndarray, mips: str):
    """The source and every mip level the loader would sample, generated like the GPU does for that texture."""
    yield rgba
    if mips == 'none': return
    h, w = rgba.shape[:2]
    if mips == 'srgb':
        # A 256-entry table: an 8192 x 8192 page converts without whole-page float temporaries.
        lin, alpha = SRGB_LUT[rgba[..., :3]], rgba[..., 3].astype(np.float32)
    elif mips == 'linear':
        lin, alpha = rgba[..., :3].astype(np.float32), rgba[..., 3].astype(np.float32)
    else:
        raise ValueError(f'unknown mip rule {mips}')
    for _ in range(int(math.floor(math.log2(max(w, h))))):
        lin, alpha = next_level(lin, alpha)
        rgb = linear_to_srgb(lin) if mips == 'srgb' else np.clip(np.round(lin), 0, 255).astype(np.uint8)
        yield np.dstack([rgb, np.clip(np.round(alpha), 0, 255).astype(np.uint8)])


def write_hdtc(astcio, png: Path, out: Path, mips: str = 'srgb', measure: dict | None = None, pad_to=None):
    """Write `out` (HDTC v1) from `png`. `measure` (options for measure_pair) returns quality figures of level 0.
    `pad_to` (width, height): the picture is extended with transparent texels at the right and bottom to that size
    (a texture whose size is not a multiple of the block; the loader then scales its UVs)."""
    with Image.open(png) as im:
        rgba = np.asarray(im.convert('RGBA'))
    if pad_to and tuple(pad_to) != (rgba.shape[1], rgba.shape[0]):
        if pad_to[0] < rgba.shape[1] or pad_to[1] < rgba.shape[0]: raise ValueError('pad_to is smaller than the picture')
        rgba = np.pad(rgba, ((0, pad_to[1] - rgba.shape[0]), (0, pad_to[0] - rgba.shape[1]), (0, 0)))
    h, w = rgba.shape[:2]
    if w % 4 or h % 4: raise ValueError(f'{png}: {w}x{h} is not a multiple of the 4x4 block')
    levels = 1 if mips == 'none' else 1 + int(math.floor(math.log2(max(w, h))))
    part = out.with_name(out.name + '.part')
    figures = None
    with tempfile.TemporaryDirectory() as d, part.open('wb') as f:
        tmp = Path(d)
        f.write(struct.pack('<5I', MAGIC, 1, w, h, levels))
        for i, level in enumerate(levels_of(rgba, mips)):
            payload, decoded = encode_level(astcio, level, tmp, decode=measure is not None and i == 0)
            if decoded is not None:
                figures = measure_pair(rgba, decoded, **measure)
                del decoded
            if i == 0: del rgba
            f.write(struct.pack('<I', len(payload))); f.write(payload)
    part.rename(out)  # an interrupted run leaves no truncated variant behind
    return figures


def measure_pair(src: np.ndarray, dec: np.ndarray, cutout: float | None = None, material: bool = False, rows: int = 1024):
    """Quality of a decoded page against its source at 1:1, in row strips (one page in memory, never a float copy of it).

    Visible texels: source alpha > 16. psnr_visible: RGB of visible texels; psnr_premult: premultiplied RGBA of every
    texel; ssim_luma: mean SSIM (7x7 box) of premultiplied Rec.709 luma over visible texels; err_* in 0..255 levels,
    largest RGB channel error of a visible texel. alpha_flips: texels whose alpha crosses `cutout` (a shader's cutout
    threshold) or 0 vs non-zero (material pages: 'no data'). Material pages (R,G normal x/z, B specular class, A
    occlusion with 0 = no data) also report the normal's angular error and texels whose specular class changes.
    """
    import cv2
    cv2.setNumThreads(8)
    h = src.shape[0]
    hist = np.zeros(256, np.int64); sse_vis = 0.0; n_vis = 0; sse_pm = 0.0; ssim_sum = 0.0; amax = 0; flips = 0
    nz_flips = 0; ang = np.zeros(181, np.int64); cls_changes = 0
    pad = 4
    for y0 in range(0, h, rows):
        a0, a1 = max(0, y0 - pad), min(h, y0 + rows + pad)
        s = src[a0:a1].astype(np.int16); d = dec[a0:a1].astype(np.int16)
        core = slice(y0 - a0, y0 - a0 + min(rows, h - y0))
        sc, dc = s[core], d[core]
        vis = sc[..., 3] > 16
        err = np.abs(sc[..., :3] - dc[..., :3]).max(axis=2)
        hist += np.bincount(err[vis].ravel(), minlength=256)[:256]
        diff = (sc[..., :3] - dc[..., :3]).astype(np.float64)
        sse_vis += float((diff[vis] ** 2).sum()); n_vis += int(vis.sum())
        pm_s = sc[..., :3].astype(np.float32) * sc[..., 3:4] / 255; pm_d = dc[..., :3].astype(np.float32) * dc[..., 3:4] / 255
        sse_pm += float(((pm_s - pm_d) ** 2).sum() + ((sc[..., 3] - dc[..., 3]).astype(np.float64) ** 2).sum())
        amax = max(amax, int(np.abs(sc[..., 3] - dc[..., 3]).max(initial=0)))
        if cutout is not None:
            t = cutout * 255
            flips += int(((sc[..., 3] >= t) != (dc[..., 3] >= t)).sum())
        nz_flips += int(((sc[..., 3] == 0) != (dc[..., 3] == 0)).sum())
        # SSIM on the strip with its margin, kept for the core rows only.
        def luma(x):
            return (x[..., :3].astype(np.float32) @ np.array([0.2126, 0.7152, 0.0722], np.float32)) * (x[..., 3].astype(np.float32) / 255)
        ls, ld = luma(s), luma(d)
        k = (7, 7); C1, C2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
        mu_s, mu_d = cv2.blur(ls, k), cv2.blur(ld, k)
        var_s = cv2.blur(ls * ls, k) - mu_s ** 2; var_d = cv2.blur(ld * ld, k) - mu_d ** 2; cov = cv2.blur(ls * ld, k) - mu_s * mu_d
        ssim = ((2 * mu_s * mu_d + C1) * (2 * cov + C2)) / ((mu_s ** 2 + mu_d ** 2 + C1) * (var_s + var_d + C2))
        ssim_sum += float(ssim[core][vis].sum())
        if material:
            data = (sc[..., 3] > 0) & (dc[..., 3] > 0)
            def normal(x):
                nx = x[..., 0].astype(np.float32) / 127.5 - 1; nz = x[..., 1].astype(np.float32) / 127.5 - 1
                ny = np.sqrt(np.clip(1 - nx * nx - nz * nz, 0, 1)); return np.stack([nx, ny, nz], -1)
            ns, nd = normal(sc[data]), normal(dc[data])
            deg = np.degrees(np.arccos(np.clip((ns * nd).sum(-1) / np.maximum(1e-6, np.linalg.norm(ns, axis=-1) * np.linalg.norm(nd, axis=-1)), -1, 1)))
            ang += np.bincount(np.minimum(180, np.round(deg).astype(np.int64)), minlength=181)[:181]
            classes = np.array([0.04, 0.08, 0.25, 1.0], np.float32) * 255
            cs = np.abs(sc[data][..., 2:3].astype(np.float32) - classes).argmin(-1); cd = np.abs(dc[data][..., 2:3].astype(np.float32) - classes).argmin(-1)
            cls_changes += int((cs != cd).sum())
    def pct(hst, q):
        total = hst.sum()
        return int(np.searchsorted(np.cumsum(hst), q * total)) if total else 0
    out = {'texels': int(src.shape[0] * src.shape[1]), 'visible': n_vis,
           'psnr_visible': round(10 * math.log10(255 ** 2 / max(1e-9, sse_vis / max(1, 3 * n_vis))), 2),
           'psnr_premult': round(10 * math.log10(255 ** 2 / max(1e-9, sse_pm / (4 * src.shape[0] * src.shape[1]))), 2),
           'ssim_luma': round(ssim_sum / max(1, n_vis), 5),
           'err_p99': pct(hist, 0.99), 'err_p999': pct(hist, 0.999), 'err_max': int(np.nonzero(hist)[0].max(initial=0)),
           'alpha_err_max': amax, 'zero_alpha_flips': nz_flips}
    if cutout is not None: out['cutout_flips'] = flips
    if material:
        out.update({'normal_deg_p99': pct(ang, 0.99), 'normal_deg_max': int(np.nonzero(ang)[0].max(initial=0)),
                    'specular_class_changes': cls_changes})
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--library', type=Path, required=True); p.add_argument('--astcio', type=Path, required=True)
    p.add_argument('--pages', type=int, nargs='*')
    a = p.parse_args()
    lj = a.library / 'library.json'
    library = json.loads(lj.read_text())
    # Only pages a sprite frame still draws from (a compacted page's old file is listed but never loaded).
    used = {f.get('page', 0) for s in library['sprites'].values() for fld in ('frames', 'shadows') for f in s.get(fld) or [] if f['rect'][2]}
    # Cell art pages (ore/gems, overlays, smudges, trees) are left out: their colour is swapped or graded at load by
    # other tools' sidecars (mem3: a variant of the listed file changed ore and craters visibly in stills).
    cell = {f.get('page', 0) for sid, s in library['sprites'].items() if sid.split(':')[0] in ('overlay', 'smudge', 'tree') for f in s.get('frames') or [] if f['rect'][2]}
    for i in cell:
        ref = library['spriteAtlasesHd'][i] if i < len(library['spriteAtlasesHd']) else None
        if ref and ref.get('compressed', {}).pop('color', None) is not None and not ref['compressed']: ref.pop('compressed')
    used -= cell
    done = 0
    for i, ref in enumerate(library.get('spriteAtlasesHd') or []):
        if not ref or i not in used or (a.pages and i not in a.pages): continue
        if ref['width'] % 4 or ref['height'] % 4: continue
        name = Path(ref['file']).stem + '.astc4x4.hdtc'
        target = a.library / name
        if not target.exists(): write_hdtc(a.astcio, a.library / ref['file'], target)
        ref.setdefault('compressed', {})['color'] = [{'file': name, 'format': 'astc4x4'}]
        done += 1
        print(f'page {i}: {name}', flush=True)
    if lj.is_symlink(): lj.unlink()
    lj.write_text(json.dumps(library, separators=(',', ':')) + '\n')
    print(json.dumps({'pages': done}))


if __name__ == '__main__':
    main()
