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


def encode_level(astcio, rgba: np.ndarray, tmp: Path) -> bytes:
    src, out = tmp / 'level.tiff', tmp / 'level.astc'
    Image.fromarray(rgba[::-1].copy(), 'RGBA').save(src)
    subprocess.run([str(astcio), 'encode', str(src), str(out), '0x44', '1.0'], check=True, capture_output=True)
    data = out.read_bytes()
    if len(data) < 16 or struct.unpack('<I', data[:4])[0] != 0x5CA1AB13 or data[4:6] != b'\x04\x04':
        raise ValueError('astcio did not write a 4x4 ASTC file')
    h, w = rgba.shape[:2]
    if len(data) - 16 != math.ceil(w / 4) * math.ceil(h / 4) * 16:
        raise ValueError('unexpected ASTC payload size')
    return data[16:]


def write_hdtc(astcio, png: Path, out: Path):
    with Image.open(png) as im:
        rgba = np.asarray(im.convert('RGBA'))
    h, w = rgba.shape[:2]
    levels = 1 + int(math.floor(math.log2(max(w, h))))
    lin, alpha = srgb_to_linear(rgba[..., :3].astype(np.float32)), rgba[..., 3].astype(np.float32)
    parts = [struct.pack('<5I', MAGIC, 1, w, h, levels)]
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        for level in range(levels):
            if level:
                lin, alpha = next_level(lin, alpha)
                rgba = np.dstack([linear_to_srgb(lin), np.clip(np.round(alpha), 0, 255).astype(np.uint8)])
            payload = encode_level(astcio, rgba, tmp)
            parts += [struct.pack('<I', len(payload)), payload]
    part = out.with_name(out.name + '.part')
    with part.open('wb') as f:
        for p in parts: f.write(p)
    part.rename(out)  # an interrupted run leaves no truncated variant behind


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
