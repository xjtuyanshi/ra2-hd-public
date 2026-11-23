#!/usr/bin/env python3
"""BC4 (one channel, 4 bits per texel) encoder and reference decoder for single-channel masks, in NumPy.

A block stores two 8-bit endpoints and a 3-bit index per texel. With e0 > e1 the palette is e0, e1 and six values
between them; with e0 <= e1 it is e0, e1, four values between them, 0 and 255. Every block is coded both ways from its
own extremes (the 0/255 way from the extremes of its other values) and keeps the smaller largest error.

Masks whose shaders test for zero (house paint: `step(1e-6, paint)`) keep that test exact: a zero texel always
decodes to 0 (both palettes have an exact 0 whenever the block has one) and a non-zero texel never takes a zero
entry. Mip levels follow the GPU's generation for an R8 texture (2x2 average of stored values); every level is coded.

  python3 bc4.py <mask.png> <out.hdtc>       (HDTC v1 like astc_hdtc.py; compressedTexture.ts reads 'bc4')
"""
from __future__ import annotations
import math, struct, sys
from pathlib import Path
import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
MAGIC = 0x43544448


def palettes(e0: np.ndarray, e1: np.ndarray) -> np.ndarray:
    """(N, 8) decoded values (float, before rounding) of blocks with endpoints e0, e1 (the BC4 UNORM rule)."""
    e0 = e0.astype(np.float32); e1 = e1.astype(np.float32)
    six = e0 > e1
    p = np.empty(e0.shape + (8,), np.float32)
    p[:, 0], p[:, 1] = e0, e1
    for i in range(2, 8):
        p[:, i] = np.where(six, ((8 - i) * e0 + (i - 1) * e1) / 7, 0)
    for i in range(2, 6):
        p[:, i] = np.where(six, p[:, i], ((6 - i) * e0 + (i - 1) * e1) / 5)
    p[:, 6] = np.where(six, p[:, 6], 0); p[:, 7] = np.where(six, p[:, 7], 255)
    return p


def decode_values(p: np.ndarray) -> np.ndarray:
    return np.clip(np.floor(p + 0.5), 0, 255)


def choose(blocks: np.ndarray, pal: np.ndarray):
    """Best index per texel (zero texels only to an exact 0, non-zero texels never to 0) and the block's largest error."""
    dec = decode_values(pal)                                   # (N, 8)
    err = np.abs(blocks[:, :, None].astype(np.float32) - dec[:, None, :])   # (N, 16, 8)
    zero_t = blocks[:, :, None] == 0; zero_p = dec[:, None, :] == 0
    err = np.where(zero_t & ~zero_p, 1e9, err)
    err = np.where(~zero_t & zero_p, 1e9, err)
    idx = err.argmin(-1)
    worst = np.take_along_axis(err, idx[..., None], -1)[..., 0].max(-1)
    return idx, worst


def encode_blocks(blocks: np.ndarray) -> np.ndarray:
    """(N, 16) uint8 texels (row-major in the block) -> (N, 8) BC4 bytes."""
    mn, mx = blocks.min(1), blocks.max(1)
    # 8-value way: e0 = max > e1 = min (a flat block falls to the other way with e0 = e1: exact).
    a_e0, a_e1 = mx, mn
    a_idx, a_err = choose(blocks, palettes(a_e0, a_e1))
    a_err = np.where(mx > mn, a_err, 1e9)
    # 0/255 way: endpoints span the texels that are neither 0 nor 255.
    mid = np.where((blocks > 0) & (blocks < 255), blocks, 0).astype(np.int16)
    lo = np.where((blocks > 0) & (blocks < 255), blocks, 255).min(1)
    hi = mid.max(1)
    has_mid = hi > 0
    b_e0 = np.where(has_mid, lo, mn).astype(np.uint8); b_e1 = np.where(has_mid, hi, mn).astype(np.uint8)
    b_e1 = np.maximum(b_e1, b_e0)
    b_idx, b_err = choose(blocks, palettes(b_e0, b_e1))
    use_a = a_err < b_err
    e0 = np.where(use_a, a_e0, b_e0).astype(np.uint8); e1 = np.where(use_a, a_e1, b_e1).astype(np.uint8)
    idx = np.where(use_a[:, None], a_idx, b_idx).astype(np.uint64)
    bits = np.zeros(len(blocks), np.uint64)
    for t in range(16): bits |= idx[:, t] << np.uint64(3 * t)
    out = np.zeros((len(blocks), 8), np.uint8)
    out[:, 0], out[:, 1] = e0, e1
    for k in range(6): out[:, 2 + k] = ((bits >> np.uint64(8 * k)) & np.uint64(0xFF)).astype(np.uint8)
    return out


def decode_blocks(data: np.ndarray) -> np.ndarray:
    """(N, 8) BC4 bytes -> (N, 16) decoded texels (reference decoder)."""
    pal = decode_values(palettes(data[:, 0], data[:, 1]))
    bits = np.zeros(len(data), np.uint64)
    for k in range(6): bits |= data[:, 2 + k].astype(np.uint64) << np.uint64(8 * k)
    idx = np.stack([((bits >> np.uint64(3 * t)) & np.uint64(7)).astype(np.int64) for t in range(16)], 1)
    return np.take_along_axis(pal, idx, 1).astype(np.uint8)


def to_blocks(img: np.ndarray) -> np.ndarray:
    h, w = img.shape
    bh, bw = -(-h // 4), -(-w // 4)
    pad = np.pad(img, ((0, bh * 4 - h), (0, bw * 4 - w)), mode='edge')
    return pad.reshape(bh, 4, bw, 4).transpose(0, 2, 1, 3).reshape(-1, 16)


def from_blocks(blocks: np.ndarray, h: int, w: int) -> np.ndarray:
    bh, bw = -(-h // 4), -(-w // 4)
    return blocks.reshape(bh, bw, 4, 4).transpose(0, 2, 1, 3).reshape(bh * 4, bw * 4)[:h, :w]


def encode_image(img: np.ndarray, rows: int = 256) -> np.ndarray:
    """Whole level, in strips of block rows (bounded memory): (blocks, 8) bytes in row-major block order."""
    h, w = img.shape
    out = []
    for y in range(0, h, rows):
        out.append(encode_blocks(to_blocks(img[y:y + rows])))
    return np.concatenate(out) if out else np.zeros((0, 8), np.uint8)


def next_level(img: np.ndarray) -> np.ndarray:
    h, w = img.shape; nh, nw = max(1, h // 2), max(1, w // 2)
    fy, fx = (2 if h > 1 else 1), (2 if w > 1 else 1)
    a = img[:nh * fy, :nw * fx].astype(np.float32).reshape(nh, fy, nw, fx).mean((1, 3))
    return np.clip(np.round(a), 0, 255).astype(np.uint8)


def write_hdtc(png: Path, out: Path, measure: bool = True) -> dict | None:
    with Image.open(png) as im:
        if im.mode not in ('L', 'P', 'RGB', 'RGBA'): raise ValueError(f'{png}: mode {im.mode}')
        img = np.asarray(im.convert('L') if im.mode == 'L' else im.getchannel('R'))
    return write_hdtc_array(img, out, measure)


def write_hdtc_array(img: np.ndarray, out: Path, measure: bool = True) -> dict | None:
    h, w = img.shape
    if w % 4 or h % 4: raise ValueError(f'{w}x{h} is not a multiple of the 4x4 block')
    levels = 1 + int(math.floor(math.log2(max(w, h))))
    figures = None
    part = out.with_name(out.name + '.part')
    with part.open('wb') as f:
        f.write(struct.pack('<5I', MAGIC, 1, w, h, levels))
        level = img
        for i in range(levels):
            data = encode_image(level)
            if measure and i == 0: figures = measure_level(level, data)
            f.write(struct.pack('<I', data.nbytes)); f.write(data.tobytes())
            if i + 1 < levels: level = next_level(level)
    part.rename(out)
    return figures


def measure_level(img: np.ndarray, data: np.ndarray, rows: int = 256) -> dict:
    """Level 0 against its reference decode: PSNR over all texels, p99.9/max error over non-zero texels, zero flips."""
    h, w = img.shape; bw = -(-w // 4)
    hist = np.zeros(256, np.int64); sse = 0.0; flips = 0
    for y in range(0, h, rows):
        strip = img[y:y + rows]; sh = strip.shape[0]
        first = (y // 4) * bw; count = -(-sh // 4) * bw
        dec = from_blocks(decode_blocks(data[first:first + count]), sh, w)
        e = np.abs(strip.astype(np.int16) - dec)
        hist += np.bincount(e[strip > 0].ravel(), minlength=256)[:256]; sse += float((e.astype(np.float64) ** 2).sum())
        flips += int(((strip == 0) != (dec == 0)).sum())
    n = h * w; nz = int(hist.sum()); cum = np.cumsum(hist)
    return {'texels': n, 'nonzero': nz, 'psnr': round(10 * math.log10(255 ** 2 / max(1e-9, sse / n)), 2),
            'err_p999': int(np.searchsorted(cum, 0.999 * nz)) if nz else 0,
            'err_max': int(np.nonzero(hist)[0].max(initial=0)), 'zero_flips': flips}


if __name__ == '__main__':
    print(write_hdtc(Path(sys.argv[1]), Path(sys.argv[2])))
