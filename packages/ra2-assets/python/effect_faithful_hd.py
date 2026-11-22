#!/usr/bin/env python3
"""Faithful 4x-5x temporally consistent HD effect sidecar builder (`effects-hd.json`).

Upscales original 1x indexed effect sprites (`AnimClass`, `ParticleClass`, and fixed-palette
SHP `BulletClass`) into compact, deduplicated 8-bit premultiplied-RGBA atlas pages:
- Preserves original silhouette envelope, stage timing, empty strobe frames, and translucency;
- Removes 1x pixel stair-steps using frame-consistent super-resolution (`realesr-animevideov3-x4`
  when available, or edge-directed corner-aware bicubic fallback for asset-free unit tests)
  combined with bidirectional optical-flow temporal stabilization;
- Locks low-frequency colour and local 3x3 palette bounds in linear light so zero alien hues,
  zero overexposure, and zero added glow can appear;
- Encodes linear-light premultiplied colour into sRGB (`sRGB_OETF(C_lin * alpha)`) alongside
  straight coverage `alpha`, matching WebGPU `rgba8unorm-srgb` hardware bilinear filtering
  with zero dark fringe over snow and zero bright fringe over dark ground;
- Deduplicates byte-identical frames across all anims, particles, and bullets, and separates
  pinned opaque combat pages, pinned translucent combat pages, and unpinned situational pages.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np
from PIL import Image

BUILDING_ANIM_SUFFIX_RE = re.compile(
    r'^(?:GA|NA|YA|CA)[A-Z0-9]{2,6}(?:_[A-Z0-9]{1,3}|MK|\d[A-Z]?|DM?)$'
)

# Anims excluded from common theater-independent effects-hd.json:
# - Landmark skyscraper collapses / corpses / weather clouds use `unit.<theater>` palette;
# - Unused map waterfall / arrow / placeholder entries never appear in skirmish combat.
UNUSED_OR_CAMPAIGN_ANIMS = frozenset({
    'ARRWE', 'ARRWN', 'ARRWNE', 'ARRWNW', 'ARRWS', 'ARRWSE', 'ARRWSW', 'ARRWW', 'ARRWDEST',
    'TUNTOP01', 'TUNTOP02', 'TUNTOP03', 'TUNTOP04',
    'WA01X', 'WA02X', 'WA03X', 'WA04X',
    'WB01X', 'WB02X', 'WB03X', 'WB04X',
    'WC01X', 'WC02X', 'WC03X', 'WC04X',
    'WD01X', 'WD02X', 'WD03X', 'WD04X',
    'INVISO', 'NAIRON_E', 'NAIRON_ED',
    'CALND6_A', 'CALND6_AD', 'CAWSH12A',
    'GAPOWR_B', 'GAWEAP_1D', 'GAWEAP_2D', 'GAWEAP_3D', 'GAWEAP_4D',
    'CRIVEXP2',
})

# Core skirmish combat anims & particles whose HD pages should fit the resident pinned budget.
PINNED_COMBAT_ANIMS = frozenset({
    # Building damage fires + flame
    'FIRE01', 'FIRE02', 'FIRE03', 'INITFIRE',
    # Always-on smoke puffs & rocket trails
    'SGRYSMK1', 'SMKPUFF', 'HTRKPUFF', 'V3TAKOFF', 'V3TRAIL', 'SMOKEY2', 'DURASMOKE',
    # Muzzle flashes & garrison flashes
    'GUNFIRE', 'VTMUZZLE', 'APMUZZLE', 'GCMUZZLE',
    'MGUN-N', 'MGUN-NE', 'MGUN-E', 'MGUN-SE', 'MGUN-S', 'MGUN-SW', 'MGUN-W', 'MGUN-NW',
    'UCBLOOD', 'UCCONS', 'UCELEC', 'UCFLASH', 'UCINIT',
    # Bullet / shell hits & sparks
    'PIFF', 'PIFFPIFF', 'XGRYSML1', 'XGRYSML2', 'INFDIE', 'TSTIMPCT', 'ELECTRO', 'EMP_FX01',
    # Ore twinkle & harvester sparks
    'TWNK1', 'OREGATH',
    # Bouncer metallic / masonry debris
    'DBRIS1LG', 'DBRIS1SM', 'DBRIS2LG', 'DBRIS2SM', 'DBRIS3LG', 'DBRIS3SM',
    'DBRIS4LG', 'DBRIS4SM', 'DBRIS5LG', 'DBRIS5SM', 'DBRIS6LG', 'DBRIS6SM',
    'DBRIS7LG', 'DBRIS7SM', 'DBRIS8LG', 'DBRIS8SM', 'DBRIS9LG', 'DBRIS9SM',
    'DBRS10LG', 'DBRS10SM',
    'DBRI-WM1', 'DBRI-WM2', 'DBRI-WM3', 'DBRI-WM4', 'DBRI-WM5', 'DBRI-WM6',
    'CRYSTAL1', 'CRYSTAL2', 'CRYSTAL3', 'CRYSTAL4',
    # Common warhead, vehicle & building death explosions
    'TWLT026', 'TWLT036', 'TWLT050', 'TWLT070', 'TWLT070T',
    'S_BANG16', 'S_BANG24', 'S_BANG34', 'S_BANG48',
    'S_BRNL20', 'S_BRNL30', 'S_BRNL40', 'S_BRNL58',
    'S_CLSN16', 'S_CLSN22', 'S_CLSN30', 'S_CLSN42', 'S_CLSN58',
    'S_TUMU22', 'S_TUMU30', 'S_TUMU42', 'S_TUMU60',
    'EXPLOSML', 'EXPLOMED', 'EXPLOLRG',
    'APOCEXP', 'VTEXPLOD', 'XGRYMED1', 'XGRYMED2',
})

PINNED_COMBAT_PARTICLES = frozenset({
    'SmallGreySmoke', 'LargeGreySmoke', 'TestSmoke',
})


def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    v = np.clip(x.astype(np.float32) / 255.0, 0.0, 1.0)
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4).astype(np.float32)


def linear_to_srgb_u8(x: np.ndarray) -> np.ndarray:
    v = np.clip(x, 0.0, 1.0)
    s = np.where(
        v <= 0.0031308,
        v * 12.92,
        1.055 * np.power(np.maximum(v, 0.0), 1.0 / 2.4) - 0.055,
    )
    return np.clip(np.rint(s * 255.0), 0, 255).astype(np.uint8)


def smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return (t * t * (3.0 - 2.0 * t)).astype(np.float32)


def extend_rgb_voronoi(rgb_u8: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """Extend foreground palette colours into transparent pixels without dark/grey bleed."""
    if not mask.any():
        return np.zeros_like(rgb_u8)
    _, labels = cv2.distanceTransformWithLabels(
        (~mask).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
    )
    lut = np.zeros((int(labels.max()) + 1, 3), dtype=np.uint8)
    lut[labels[mask]] = rgb_u8[mask]
    vor_lin = srgb_to_linear(lut[labels])
    blurred = cv2.GaussianBlur(vor_lin, (0, 0), 0.85)
    out_lin = np.where(mask[..., None], srgb_to_linear(rgb_u8), blurred)
    return linear_to_srgb_u8(out_lin)


def upscale_alpha_faithful(
    mask_1x: np.ndarray,
    scale: int,
    sr_mask_4x: np.ndarray | None = None,
) -> np.ndarray:
    """Build smooth, stair-step-free 4x/5x alpha faithful to the 1x binary silhouette.

    Combines Euclidean signed-distance contour smoothing (which removes 1:1, 2:1, and 3:1
    pixel staircases and L-shelves cleanly with ~1.000 area preservation) with SR contour
    guidance and explicit protection of 1-2px sparks/glints.
    """
    h, w = mask_1x.shape
    th, tw = h * scale, w * scale
    m_f = mask_1x.astype(np.float32)

    # Exact upsampled 1x binary grid -> signed Euclidean distance in HD texels
    up_bin = np.repeat(np.repeat(mask_1x.astype(np.uint8), scale, axis=0), scale, axis=1)
    # Pad by scale with 0 so boundary pixels measure true distance to outside
    up_pad = np.pad(up_bin, scale, mode='constant', constant_values=0)
    dist_in = cv2.distanceTransform(up_pad, cv2.DIST_L2, 5)[scale:-scale, scale:-scale]
    dist_out = cv2.distanceTransform(1 - up_pad, cv2.DIST_L2, 5)[scale:-scale, scale:-scale]
    sdf = (dist_in - dist_out).astype(np.float32)
    # Smooth along contour at sigma = 0.62 * scale to erase 1x/2x/3x pixel staircases without shrinking
    sdf_smooth = cv2.GaussianBlur(sdf, (0, 0), 0.62 * scale)
    sdf_aa = smoothstep(-0.75, 0.75, sdf_smooth)

    bilin = cv2.resize(m_f, (tw, th), interpolation=cv2.INTER_LINEAR)
    if sr_mask_4x is not None:
        sr_t = (
            cv2.resize(sr_mask_4x, (tw, th), interpolation=cv2.INTER_LINEAR)
            if sr_mask_4x.shape != (th, tw)
            else sr_mask_4x
        )
        sr_aa = smoothstep(0.36, 0.64, 0.50 * sr_t + 0.50 * bilin)
        contour_aa = 0.65 * sdf_aa + 0.35 * sr_aa
        contour_aa = smoothstep(0.22, 0.78, contour_aa)
    else:
        contour_aa = sdf_aa

    # Preserve isolated 1-2px sparks, embers, and thin tips (where SDF Gaussian would round tips)
    nb = (
        np.pad(m_f, 1)[1:-1, :-2]
        + np.pad(m_f, 1)[1:-1, 2:]
        + np.pad(m_f, 1)[:-2, 1:-1]
        + np.pad(m_f, 1)[2:, 1:-1]
    )
    thin_1x = (mask_1x & (nb <= 2.0)).astype(np.float32)
    if thin_1x.any():
        thin_hd = cv2.resize(thin_1x, (tw, th), interpolation=cv2.INTER_LINEAR)
        spark_keep = smoothstep(0.28, 0.58, bilin) * np.clip(thin_hd * 1.5, 0.0, 1.0)
        contour_aa = np.maximum(contour_aa, spark_keep)

    dil_1x = cv2.dilate(mask_1x.astype(np.uint8), np.ones((3, 3), np.uint8), iterations=1)
    gate = np.repeat(np.repeat(dil_1x, scale, axis=0), scale, axis=1) > 0
    return np.where(gate, contour_aa, 0.0).astype(np.float32)


def constrain_colour_faithful(
    sr_rgb_u8: np.ndarray,
    orig_ext_rgb_u8: np.ndarray,
    scale: int,
) -> np.ndarray:
    """Lock 4x/5x SR colours to original 1x palette hues and local 3x3 linear bounds."""
    h, w = orig_ext_rgb_u8.shape[:2]
    th, tw = h * scale, w * scale
    sr_lin = srgb_to_linear(sr_rgb_u8)
    if sr_lin.shape[:2] != (th, tw):
        interp = cv2.INTER_AREA if sr_lin.shape[0] > th else cv2.INTER_CUBIC
        sr_lin = cv2.resize(sr_lin, (tw, th), interpolation=interp)

    orig_lin_1x = srgb_to_linear(orig_ext_rgb_u8)
    orig_lin_hd = cv2.resize(orig_lin_1x, (tw, th), interpolation=cv2.INTER_LINEAR)

    # Use sigma = 1.85 * scale (above the 1x pixel Nyquist grid) so 1x blockiness is NOT re-injected
    # while regional hue and brightness stay 100% locked to the original palette.
    sigma = 1.85 * scale
    sr_low = cv2.GaussianBlur(sr_lin, (0, 0), sigma)
    orig_low = cv2.GaussianBlur(orig_lin_hd, (0, 0), sigma)
    corrected = sr_lin + (orig_low - sr_low)

    k3 = np.ones((3, 3), np.uint8)
    lo_hd = cv2.GaussianBlur(
        cv2.resize(cv2.erode(orig_lin_1x, k3), (tw, th), interpolation=cv2.INTER_LINEAR),
        (0, 0),
        0.55 * scale,
    )
    hi_hd = cv2.GaussianBlur(
        cv2.resize(cv2.dilate(orig_lin_1x, k3), (tw, th), interpolation=cv2.INTER_LINEAR),
        (0, 0),
        0.55 * scale,
    )
    return np.clip(corrected, lo_hd, hi_hd).astype(np.float32)


def temporal_stabilize_flow(
    frames_lin: list[np.ndarray],
    alphas: list[np.ndarray],
    loop: bool,
    strength: float = 0.30,
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Bidirectional optical-flow temporal stabilization with strict photometric gating."""
    n = len(frames_lin)
    if n < 3 or strength <= 0.0:
        return frames_lin, alphas
    h, w = alphas[0].shape
    if h < 12 or w < 12:
        return frames_lin, alphas

    dis = cv2.DISOpticalFlow.create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    grays = [
        np.clip(
            (0.299 * f[..., 0] + 0.587 * f[..., 1] + 0.114 * f[..., 2]) * a * 255.0,
            0,
            255,
        ).astype(np.uint8)
        for f, a in zip(frames_lin, alphas)
    ]
    grid_x, grid_y = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))

    out_c: list[np.ndarray] = []
    out_a: list[np.ndarray] = []
    for i in range(n):
        prev_i = (i - 1) % n if loop else i - 1
        next_i = (i + 1) % n if loop else i + 1
        acc_c = frames_lin[i].copy()
        acc_a = alphas[i].copy()
        w_sum = np.ones((h, w), dtype=np.float32)

        for nb_i in (prev_i, next_i):
            if nb_i < 0 or nb_i >= n:
                continue
            flow = dis.calc(grays[i], grays[nb_i], None)
            map_x = grid_x + flow[..., 0]
            map_y = grid_y + flow[..., 1]
            warped_c = cv2.remap(
                frames_lin[nb_i], map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
            )
            warped_a = cv2.remap(
                alphas[nb_i], map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0.0
            )
            diff_c = np.abs(warped_c - frames_lin[i]).max(axis=-1)
            diff_a = np.abs(warped_a - alphas[i])
            gate = np.exp(-((diff_c / 0.06) ** 2 + (diff_a / 0.12) ** 2)).astype(np.float32) * (0.5 * strength)
            acc_c += warped_c * gate[..., None]
            acc_a += warped_a * gate
            w_sum += gate

        out_c.append((acc_c / w_sum[..., None]).astype(np.float32))
        out_a.append(np.clip(acc_a / w_sum, 0.0, 1.0).astype(np.float32))
    return out_c, out_a


def encode_premultiplied_srgb_rgba(colour_lin: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """Encode linear colour * alpha into sRGB RGB + straight u8 alpha for rgba8unorm-srgb."""
    a_u8 = np.clip(np.rint(alpha * 255.0), 0, 255).astype(np.uint8)
    a_quant = a_u8.astype(np.float32) / 255.0
    rgb_u8 = linear_to_srgb_u8(colour_lin * a_quant[..., None])
    zero = a_u8 == 0
    if zero.any():
        rgb_u8[zero] = 0
    return np.dstack([rgb_u8, a_u8])


def choose_scale(max_crop_dim: int) -> int:
    """5x for small/medium combat effects (<= 56 native px), 4x for larger effects."""
    return 5 if max_crop_dim <= 56 else 4


SrRunner = Callable[[np.ndarray], np.ndarray]


def make_bicubic_sr4x_runner() -> SrRunner:
    """Deterministic CPU 4x runner for unit tests when Real-ESRGAN binary is not invoked."""
    def _run(sheet_rgb: np.ndarray) -> np.ndarray:
        h, w = sheet_rgb.shape[:2]
        lin = srgb_to_linear(sheet_rgb)
        up = np.clip(cv2.resize(lin, (w * 4, h * 4), interpolation=cv2.INTER_CUBIC), 0.0, 1.0)
        return linear_to_srgb_u8(up)
    return _run


SrBatchRunner = Callable[[list[np.ndarray]], list[np.ndarray]]


def make_esrgan_batch_runner(
    esrgan_bin: Path,
    scratch_dir: Path,
    model: str = 'realesr-animevideov3-x4',
    gpurun: Path | None = None,
    slots_dir: Path | None = None,
) -> SrBatchRunner:
    """Run `realesrgan-ncnn-vulkan` in folder batch mode (`-i dir -o dir`) under a single `gpurun` slot."""
    scratch_dir.mkdir(parents=True, exist_ok=True)

    def _run_batch(sheets: list[np.ndarray]) -> list[np.ndarray]:
        digests = [
            hashlib.blake2b(
                s.tobytes() + f':{s.shape[1]}x{s.shape[0]}:{model}'.encode('ascii'),
                digest_size=12,
            ).hexdigest()
            for s in sheets
        ]
        missing = [i for i, d in enumerate(digests) if not (scratch_dir / f'sr_cache_{d}.png').exists()]
        if missing:
            if slots_dir is not None:
                for lock in ('PAUSE', 'PERF_QUIET'):
                    if (slots_dir / lock).exists():
                        raise RuntimeError(f'{lock} is active in {slots_dir}; refusing GPU upscale')
            in_dir = scratch_dir / 'batch_in'
            out_dir = scratch_dir / 'batch_out'
            for d in (in_dir, out_dir):
                d.mkdir(parents=True, exist_ok=True)
                for old in d.glob('*.png'):
                    old.unlink(missing_ok=True)
            for idx in missing:
                Image.fromarray(sheets[idx], 'RGB').save(in_dir / f'sheet_{idx:04d}.png')
            cmd: list[str] = []
            if gpurun is not None and gpurun.exists():
                cmd.extend(['python3', str(gpurun), '--tag', f'fx_hd_batch_{model}', '--'])
            cmd.extend([
                str(esrgan_bin),
                '-i', str(in_dir),
                '-o', str(out_dir),
                '-n', model,
                '-s', '4',
                '-m', str(esrgan_bin.parent / 'models'),
                '-t', '256',
                '-f', 'png',
            ])
            try:
                subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                for idx in missing:
                    produced = out_dir / f'sheet_{idx:04d}.png'
                    produced.replace(scratch_dir / f'sr_cache_{digests[idx]}.png')
            finally:
                for d in (in_dir, out_dir):
                    for f in d.glob('*.png'):
                        f.unlink(missing_ok=True)

        results: list[np.ndarray] = []
        for d in digests:
            with Image.open(scratch_dir / f'sr_cache_{d}.png') as im:
                results.append(np.asarray(im.convert('RGB')))
        return results

    return _run_batch


@dataclass
class CroppedHdFrame:
    rgba: np.ndarray  # (uh, uw, 4) uint8 premultiplied sRGB + straight alpha
    offset: tuple[float, float]  # top-left in native pixels relative to canvas centre
    bucket: str  # 'pinned_opaque' | 'pinned_translucent' | 'unpinned'
    digest: str


def _bucket_rank(bucket: str) -> int:
    if bucket == 'pinned_opaque':
        return 2
    if bucket == 'pinned_translucent':
        return 1
    return 0


def select_eligible_entries(
    effects: dict[str, Any],
    building_layer_anims: set[str] | None = None,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Select all theater-independent non-remapped anims, particles, and SHP bullets."""
    bldg = building_layer_anims or set()
    anims_out: dict[str, dict[str, Any]] = {}
    for aid, a in sorted(effects.get('anims', {}).items()):
        if aid in bldg or aid in UNUSED_OR_CAMPAIGN_ANIMS:
            continue
        if a.get('palette') != 'anim':
            continue
        sp_ref = a.get('sprite')
        if not isinstance(sp_ref, str) or sp_ref not in effects['sprites']:
            continue
        if BUILDING_ANIM_SUFFIX_RE.match(aid) and aid not in {'GAPOWR_B', 'CARYLAND'}:
            # Keep genuine standalone effects like CARYLAND; skip unreferenced building layers
            if aid.endswith(('MK', '_A', '_B', '_C', '_D', '_E', '_F', '_G', '_H', '_S', 'DM')):
                continue
        sp = effects['sprites'][sp_ref]
        if not any(fr['rect'][2] > 0 and fr['rect'][3] > 0 for fr in sp.get('frames', [])):
            continue
        anims_out[aid] = a

    particles_out: dict[str, dict[str, Any]] = {}
    for pid, p in sorted(effects.get('particles', {}).items()):
        if p.get('palette') != 'anim':
            continue
        sp_ref = p.get('sprite')
        if isinstance(sp_ref, str) and sp_ref in effects['sprites']:
            particles_out[pid] = p

    bullets_out: dict[str, dict[str, Any]] = {}
    for bid, b in sorted(effects.get('bullets', {}).items()):
        if b.get('voxel') or b.get('palette') == 'unit':
            continue
        sp_ref = b.get('sprite')
        if isinstance(sp_ref, str) and sp_ref in effects['sprites']:
            sp = effects['sprites'][sp_ref]
            if any(fr['rect'][2] > 0 and fr['rect'][3] > 0 for fr in sp.get('frames', [])):
                bullets_out[bid] = b

    return anims_out, particles_out, bullets_out


def pack_rgba_pages(
    unique_frames: list[CroppedHdFrame],
    page_prefix: str = 'effects-hd-',
    max_width: int = 4096,
    max_height: int = 4096,
    gutter: int = 2,
) -> tuple[list[tuple[str, np.ndarray]], dict[str, tuple[int, tuple[int, int, int, int]]]]:
    """Shelf-pack deduplicated RGBA frames by residency bucket into tight multiple-of-4 pages."""
    pages: list[tuple[str, np.ndarray]] = []
    placements: dict[str, tuple[int, tuple[int, int, int, int]]] = {}

    for bucket in ('pinned_opaque', 'pinned_translucent', 'unpinned'):
        group = [f for f in unique_frames if f.bucket == bucket]
        if not group:
            continue
        # Sort tallest-first for high shelf-packing density
        group.sort(key=lambda f: (-f.rgba.shape[0], -f.rgba.shape[1], f.digest))

        total_area = sum((f.rgba.shape[1] + gutter) * (f.rgba.shape[0] + gutter) for f in group)
        max_fw = max(f.rgba.shape[1] + gutter * 2 for f in group)
        page_w = 2048 if (total_area <= 2048 * 1536 and max_fw <= 2048) else max_width
        page_w = max(page_w, ((max_fw + 3) // 4) * 4)

        cur_items: list[tuple[CroppedHdFrame, int, int]] = []
        cur_x = gutter
        cur_y = gutter
        shelf_h = 0

        def _flush_page() -> None:
            nonlocal cur_items, cur_x, cur_y, shelf_h
            if not cur_items:
                return
            used_h = max(y + f.rgba.shape[0] + gutter for f, _, y in cur_items)
            used_w = max(x + f.rgba.shape[1] + gutter for f, x, _ in cur_items)
            pw = max(64, ((min(page_w, max(used_w, 64)) + 3) // 4) * 4)
            ph = max(4, ((used_h + 3) // 4) * 4)
            canvas = np.zeros((ph, pw, 4), dtype=np.uint8)
            page_idx = len(pages)
            fname = f'{page_prefix}{page_idx}.png'
            for f, x, y in cur_items:
                fh, fw = f.rgba.shape[:2]
                canvas[y:y + fh, x:x + fw] = f.rgba
                placements[f.digest] = (page_idx, (x, y, fw, fh))
            pages.append((fname, canvas))
            cur_items = []
            cur_x = gutter
            cur_y = gutter
            shelf_h = 0

        for f in group:
            fh, fw = f.rgba.shape[:2]
            if cur_x + fw + gutter > page_w:
                cur_y += shelf_h + gutter
                cur_x = gutter
                shelf_h = 0
            if cur_y + fh + gutter > max_height and cur_items:
                _flush_page()
            cur_items.append((f, cur_x, cur_y))
            cur_x += fw + gutter
            shelf_h = max(shelf_h, fh)

        _flush_page()

    return pages, placements


def build_faithful_effects_hd(
    effects_dir: Path,
    out_dir: Path,
    sr_runner: SrRunner | None = None,
    sr_mask_runner: SrRunner | None = None,
    building_layer_anims: set[str] | None = None,
    only_ids: set[str] | None = None,
    temporal_strength: float = 0.30,
    sr_batch_runner: SrBatchRunner | None = None,
) -> dict[str, Any]:
    """Upscale original effects from `effects_dir` and write `effects-hd.json` + PNG pages to `out_dir`."""
    effects = json.loads((effects_dir / 'effects.json').read_text(encoding='utf-8'))
    palettes: dict[str, np.ndarray] = {}
    for pkey in ('anim', 'palette'):
        rel = effects.get('palettes', {}).get(pkey)
        if rel and (effects_dir / rel).exists():
            with Image.open(effects_dir / rel) as im:
                palettes[pkey] = np.asarray(im.convert('RGB'))[0]
    if 'palette' not in palettes and 'anim' in palettes:
        palettes['palette'] = palettes['anim']

    indexed_pages: dict[int, np.ndarray] = {}

    def get_indexed_page(p: int) -> np.ndarray:
        if p not in indexed_pages:
            with Image.open(effects_dir / effects['spriteAtlases'][p]['file']) as im:
                indexed_pages[p] = np.asarray(im)
        return indexed_pages[p]

    anims_in, particles_in, bullets_in = select_eligible_entries(effects, building_layer_anims)
    if only_ids is not None:
        anims_in = {k: v for k, v in anims_in.items() if k in only_ids}
        particles_in = {k: v for k, v in particles_in.items() if k in only_ids}
        bullets_in = {k: v for k, v in bullets_in.items() if k in only_ids}

    # Group work by (sprite_key, palette_key, loop_flag, rotates_flag) so shared sprites
    # (e.g. FIRE01 & INITFIRE, SGRYSMK1 & SmallGreySmoke, CANNON & FLAKTPROJ) upscale ONCE!
    sprite_jobs: dict[tuple[str, str], dict[str, Any]] = {}

    def _register_job(
        sprite_key: str,
        pal_key: str,
        is_translucent: bool,
        is_pinned: bool,
        loop: bool,
        temporal: bool,
    ) -> None:
        bucket = (
            ('pinned_translucent' if is_translucent else 'pinned_opaque')
            if is_pinned
            else 'unpinned'
        )
        key = (sprite_key, pal_key)
        job = sprite_jobs.get(key)
        if job is None:
            sprite_jobs[key] = {
                'sprite_key': sprite_key,
                'pal_key': pal_key,
                'bucket': bucket,
                'loop': loop,
                'temporal': temporal,
            }
        else:
            if _bucket_rank(bucket) > _bucket_rank(job['bucket']):
                job['bucket'] = bucket
            job['loop'] = job['loop'] or loop
            job['temporal'] = job['temporal'] and temporal

    for aid, a in anims_in.items():
        translucent = bool(a.get('translucent') or (a.get('translucency') or 0) > 0)
        loop = (a.get('loopCount') or 1) < 0 or (a.get('loopCount') or 1) > 1
        # Directional strobe muzzles (MGUN-*) have alternating empty frames -> do not flow across strobes
        temporal = not aid.startswith('MGUN-')
        _register_job(a['sprite'], 'anim', translucent, aid in PINNED_COMBAT_ANIMS, loop, temporal)

    for pid, p in particles_in.items():
        translucent = bool(
            p.get('translucent')
            or (p.get('translucency') or 0) > 0
            or pid in PINNED_COMBAT_PARTICLES
        )
        _register_job(p['sprite'], 'anim', translucent, pid in PINNED_COMBAT_PARTICLES, False, True)

    for bid, b in bullets_in.items():
        pal_key = 'anim' if b.get('palette') == 'anim' else 'palette'
        translucent = bool(b.get('translucent'))
        # Rotating 32-direction projectiles represent angles rather than time stages -> no temporal flow
        temporal = not bool(b.get('rotates'))
        _register_job(b['sprite'], pal_key, translucent, True, False, temporal)

    # Deduplicated frame table keyed by content+scale digest
    unique_by_digest: dict[str, CroppedHdFrame] = {}
    sprite_results: dict[tuple[str, str], tuple[int, list[tuple[str, tuple[float, float]] | None]]] = {}

    # Phase 1: Extract all non-empty 1x frames across all sprites and pack them onto <=1024x1024
    # mega-sheets so Real-ESRGAN runs ~15 batched sheets instead of hundreds of tiny processes.
    margin = 10
    prepared_sprites: list[dict[str, Any]] = []
    mega_cells: list[tuple[int, int, np.ndarray]] = []  # (prep_idx, seq_i, padded_rgb)

    for key, job in sorted(sprite_jobs.items()):
        sp = effects['sprites'][job['sprite_key']]
        pal = palettes[job['pal_key']]
        cw, ch = sp['canvas']
        cx0, cy0 = cw // 2, ch // 2
        frames_meta = sp['frames']

        idx_frames: list[np.ndarray | None] = []
        union = np.zeros((ch, cw), dtype=bool)
        max_crop_dim = 1
        for fr in frames_meta:
            x, y, w, h = fr['rect']
            if w <= 0 or h <= 0:
                idx_frames.append(None)
                continue
            max_crop_dim = max(max_crop_dim, w, h)
            canvas = np.zeros((ch, cw), dtype=np.uint8)
            px, py = cx0 + fr['offset'][0], cy0 + fr['offset'][1]
            x0, y0 = max(0, px), max(0, py)
            x1, y1 = min(cw, px + w), min(ch, py + h)
            if x1 > x0 and y1 > y0:
                src = get_indexed_page(fr.get('page', 0))[y + (y0 - py):y + (y1 - py), x + (x0 - px):x + (x1 - px)]
                canvas[y0:y1, x0:x1] = src
            if not (canvas > 0).any():
                idx_frames.append(None)
                continue
            union |= canvas > 0
            idx_frames.append(canvas)

        scale = choose_scale(max_crop_dim)
        if not union.any():
            sprite_results[key] = (scale, [None] * len(frames_meta))
            continue

        ys, xs = np.nonzero(union)
        pad = 2
        bx0, by0 = max(0, int(xs.min()) - pad), max(0, int(ys.min()) - pad)
        bx1, by1 = min(cw, int(xs.max()) + 1 + pad), min(ch, int(ys.max()) + 1 + pad)
        bw, bh = bx1 - bx0, by1 - by0
        non_empty_indices = [i for i, f in enumerate(idx_frames) if f is not None]

        ext_crops: list[np.ndarray] = []
        masks_1x: list[np.ndarray] = []
        prep_idx = len(prepared_sprites)
        for seq_i, fi in enumerate(non_empty_indices):
            crop_idx = idx_frames[fi][by0:by1, bx0:bx1]  # type: ignore[index]
            m = crop_idx > 0
            rgb = pal[crop_idx]
            ext = extend_rgb_voronoi(rgb, m)
            ext_crops.append(ext)
            masks_1x.append(m)
            padded_rgb = np.pad(ext, ((margin, margin), (margin, margin), (0, 0)), mode='edge')
            mega_cells.append((prep_idx, seq_i, padded_rgb))

        prepared_sprites.append({
            'key': key,
            'job': job,
            'scale': scale,
            'total_len': len(frames_meta),
            'non_empty_indices': non_empty_indices,
            'bx0': bx0,
            'by0': by0,
            'bw': bw,
            'bh': bh,
            'cx0': cx0,
            'cy0': cy0,
            'ext_crops': ext_crops,
            'masks_1x': masks_1x,
            'sr_crops': [None] * len(non_empty_indices),
        })

    # Shelf-pack `mega_cells` onto <= 1024x1024 input sheets and run all sheets in one batch!
    mega_limit = 1024
    packed_sheets: list[tuple[np.ndarray, list[tuple[int, int, int, int]]]] = []
    cur_sheet_items: list[tuple[int, int, np.ndarray, int, int]] = []
    sx_cur, sy_cur, sh_cur = 0, 0, 0

    def _stage_mega_sheet() -> None:
        nonlocal cur_sheet_items, sx_cur, sy_cur, sh_cur
        if not cur_sheet_items:
            return
        sw = max(x + cell.shape[1] for _, _, cell, x, _ in cur_sheet_items)
        sh = max(y + cell.shape[0] for _, _, cell, _, y in cur_sheet_items)
        sheet_rgb = np.zeros((sh, sw, 3), dtype=np.uint8)
        coords: list[tuple[int, int, int, int]] = []
        for p_idx, seq_i, cell, x, y in cur_sheet_items:
            ch_c, cw_c = cell.shape[:2]
            sheet_rgb[y:y + ch_c, x:x + cw_c] = cell
            coords.append((p_idx, seq_i, x, y))
        packed_sheets.append((sheet_rgb, coords))
        cur_sheet_items = []
        sx_cur = 0
        sy_cur = 0
        sh_cur = 0

    for p_idx, seq_i, cell in mega_cells:
        ch_c, cw_c = cell.shape[:2]
        if sx_cur + cw_c > mega_limit and sx_cur > 0:
            sy_cur += sh_cur
            sx_cur = 0
            sh_cur = 0
        if sy_cur + ch_c > mega_limit and cur_sheet_items:
            _stage_mega_sheet()
        cur_sheet_items.append((p_idx, seq_i, cell, sx_cur, sy_cur))
        sx_cur += cw_c
        sh_cur = max(sh_cur, ch_c)
    _stage_mega_sheet()

    if sr_batch_runner is not None:
        sr_outputs = sr_batch_runner([s for s, _ in packed_sheets])
    else:
        assert sr_runner is not None
        sr_outputs = [sr_runner(s) for s, _ in packed_sheets]

    for sr_out, (_, coords) in zip(sr_outputs, packed_sheets):
        for p_idx, seq_i, x, y in coords:
            ps = prepared_sprites[p_idx]
            bw_p, bh_p = ps['bw'], ps['bh']
            cx4 = (x + margin) * 4
            cy4 = (y + margin) * 4
            ps['sr_crops'][seq_i] = sr_out[cy4:cy4 + bh_p * 4, cx4:cx4 + bw_p * 4]

    # Phase 2: Colour lock, SDF+spark contour alpha, optical-flow stabilization, and deduplication
    for ps in prepared_sprites:
        key = ps['key']
        job = ps['job']
        scale = ps['scale']
        bx0, by0, cx0, cy0 = ps['bx0'], ps['by0'], ps['cx0'], ps['cy0']
        non_empty_indices = ps['non_empty_indices']

        c_hd_list: list[np.ndarray] = []
        a_hd_list: list[np.ndarray] = []
        for seq_i in range(len(non_empty_indices)):
            sr_crop = ps['sr_crops'][seq_i]
            sm_crop = (
                sr_mask_runner(
                    np.pad(
                        (ps['masks_1x'][seq_i].astype(np.uint8) * 255)[..., None].repeat(3, axis=2),
                        ((margin, margin), (margin, margin), (0, 0)),
                        mode='constant',
                    )
                )[margin * 4:(margin + ps['bh']) * 4, margin * 4:(margin + ps['bw']) * 4, 0].astype(np.float32) / 255.0
                if sr_mask_runner is not None
                else None
            )
            c_hd_list.append(constrain_colour_faithful(sr_crop, ps['ext_crops'][seq_i], scale))
            a_hd_list.append(upscale_alpha_faithful(ps['masks_1x'][seq_i], scale, sm_crop))

        if job['temporal'] and temporal_strength > 0.0 and len(c_hd_list) >= 3:
            c_hd_list, a_hd_list = temporal_stabilize_flow(
                c_hd_list, a_hd_list, loop=job['loop'], strength=temporal_strength
            )

        out_refs: list[tuple[str, tuple[float, float]] | None] = [None] * ps['total_len']
        for seq_i, fi in enumerate(non_empty_indices):
            rgba_full = encode_premultiplied_srgb_rgba(c_hd_list[seq_i], a_hd_list[seq_i])
            nz_y, nz_x = np.nonzero(rgba_full[..., 3] > 0)
            if len(nz_x) == 0:
                out_refs[fi] = None
                continue
            ux0, uy0 = int(nz_x.min()), int(nz_y.min())
            ux1, uy1 = int(nz_x.max()) + 1, int(nz_y.max()) + 1
            cropped = np.ascontiguousarray(rgba_full[uy0:uy1, ux0:ux1])
            off_x = round((bx0 - cx0) + ux0 / scale, 4)
            off_y = round((by0 - cy0) + uy0 / scale, 4)
            h_digest = hashlib.blake2b(
                cropped.tobytes() + f':{cropped.shape[1]}x{cropped.shape[0]}@{scale}'.encode('ascii'),
                digest_size=16,
            ).hexdigest()
            existing = unique_by_digest.get(h_digest)
            if existing is None:
                unique_by_digest[h_digest] = CroppedHdFrame(
                    rgba=cropped,
                    offset=(off_x, off_y),
                    bucket=job['bucket'],
                    digest=h_digest,
                )
            elif _bucket_rank(job['bucket']) > _bucket_rank(existing.bucket):
                existing.bucket = job['bucket']
            out_refs[fi] = (h_digest, (off_x, off_y))

        sprite_results[key] = (scale, out_refs)

    pages, placements = pack_rgba_pages(list(unique_by_digest.values()))
    out_dir.mkdir(parents=True, exist_ok=True)
    pages_json: list[dict[str, Any]] = []
    page_buckets: list[str] = []
    # Map each page index to its bucket for memory reporting
    digest_to_bucket = {d: f.bucket for d, f in unique_by_digest.items()}
    page_idx_bucket: dict[int, str] = {}
    for d, (pidx, _) in placements.items():
        page_idx_bucket[pidx] = digest_to_bucket[d]

    for pidx, (fname, canvas) in enumerate(pages):
        Image.fromarray(canvas, 'RGBA').save(out_dir / fname, compress_level=6)
        pages_json.append({
            'file': fname,
            'width': int(canvas.shape[1]),
            'height': int(canvas.shape[0]),
        })
        page_buckets.append(page_idx_bucket.get(pidx, 'unpinned'))

    def _build_anim_record(sprite_key: str, pal_key: str) -> tuple[dict[str, Any], set[str]]:
        scale, refs = sprite_results[(sprite_key, pal_key)]
        frames_json: list[dict[str, Any] | None] = []
        digests_used: set[str] = set()
        for item in refs:
            if item is None:
                frames_json.append(None)
                continue
            digest, (ox, oy) = item
            digests_used.add(digest)
            pidx, (rx, ry, rw, rh) = placements[digest]
            frames_json.append({
                'page': pidx,
                'rect': [rx, ry, rw, rh],
                'offset': [ox, oy],
            })
        return {'scale': scale, 'faithful': True, 'frames': frames_json}, digests_used

    anims_hd: dict[str, Any] = {}
    particles_hd: dict[str, Any] = {}
    bullets_hd: dict[str, Any] = {}
    per_effect_memory: list[dict[str, Any]] = []

    # Count how many entries share each unique frame digest for fair shared-memory accounting
    digest_ref_counts: dict[str, int] = {}
    entry_specs: list[tuple[str, str, str, str]] = []
    for aid, a in sorted(anims_in.items()):
        entry_specs.append(('anim', aid, a['sprite'], 'anim'))
    for pid, p in sorted(particles_in.items()):
        entry_specs.append(('particle', pid, p['sprite'], 'anim'))
    for bid, b in sorted(bullets_in.items()):
        entry_specs.append(('bullet', bid, b['sprite'], 'anim' if b.get('palette') == 'anim' else 'palette'))

    for _, _, sp_key, pal_key in entry_specs:
        _, refs = sprite_results[(sp_key, pal_key)]
        for item in {r[0] for r in refs if r is not None}:
            digest_ref_counts[item] = digest_ref_counts.get(item, 0) + 1

    for kind, eid, sp_key, pal_key in entry_specs:
        rec, digests = _build_anim_record(sp_key, pal_key)
        if kind == 'anim':
            anims_hd[eid] = rec
        elif kind == 'particle':
            particles_hd[eid] = rec
        else:
            bullets_hd[eid] = rec

        exclusive_bytes = sum(
            int(unique_by_digest[d].rgba.shape[0] * unique_by_digest[d].rgba.shape[1] * 4)
            for d in digests
        )
        amortized_bytes = sum(
            (unique_by_digest[d].rgba.shape[0] * unique_by_digest[d].rgba.shape[1] * 4)
            / max(1, digest_ref_counts[d])
            for d in digests
        )
        used_pages = sorted({placements[d][0] for d in digests})
        per_effect_memory.append({
            'kind': kind,
            'id': eid,
            'sprite': sp_key,
            'scale': rec['scale'],
            'totalFrames': len(rec['frames']),
            'nonEmptyFrames': sum(1 for f in rec['frames'] if f is not None),
            'uniqueFrames': len(digests),
            'pages': used_pages,
            'pinned': any(page_buckets[p] != 'unpinned' for p in used_pages),
            'rawRectBytes': exclusive_bytes,
            'amortizedBytes': round(amortized_bytes),
            'amortizedKiB': round(amortized_bytes / 1024.0, 2),
        })

    hd_lib: dict[str, Any] = {
        'version': 1,
        'pages': pages_json,
        'anims': anims_hd,
        'particles': particles_hd,
        'bullets': bullets_hd,
    }
    (out_dir / 'effects-hd.json').write_text(json.dumps(hd_lib, separators=(',', ':')) + '\n', encoding='utf-8')

    page_summary = []
    pinned_vram_bytes = 0
    total_vram_bytes = 0
    total_png_bytes = 0
    for pidx, pmeta in enumerate(pages_json):
        vram = pmeta['width'] * pmeta['height'] * 4
        fsize = (out_dir / pmeta['file']).stat().st_size
        bkt = page_buckets[pidx]
        total_vram_bytes += vram
        total_png_bytes += fsize
        if bkt != 'unpinned':
            pinned_vram_bytes += vram
        page_summary.append({
            'page': pidx,
            'file': pmeta['file'],
            'width': pmeta['width'],
            'height': pmeta['height'],
            'bucket': bkt,
            'pinned': bkt != 'unpinned',
            'gpuMiB_noMip': round(vram / (1024 * 1024), 3),
            'diskMiB': round(fsize / (1024 * 1024), 3),
        })

    report = {
        'counts': {
            'anims': len(anims_hd),
            'particles': len(particles_hd),
            'bullets': len(bullets_hd),
            'uniqueSpritesUpscaled': len(sprite_jobs),
            'uniqueFramesPacked': len(unique_by_digest),
            'pages': len(pages_json),
        },
        'memory': {
            'pinnedResidentGpuMiB': round(pinned_vram_bytes / (1024 * 1024), 2),
            'totalAllPagesGpuMiB': round(total_vram_bytes / (1024 * 1024), 2),
            'totalDiskPngMiB': round(total_png_bytes / (1024 * 1024), 2),
        },
        'pages': page_summary,
        'effects': per_effect_memory,
    }
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--effects-dir', type=Path, required=True)
    ap.add_argument('--out-dir', type=Path, required=True)
    ap.add_argument('--report-json', type=Path, required=True)
    ap.add_argument('--esrgan-bin', type=Path, required=True)
    ap.add_argument('--scratch-dir', type=Path, required=True)
    ap.add_argument('--model', default='realesr-animevideov3-x4')
    ap.add_argument('--gpurun', type=Path, default=None)
    ap.add_argument('--slots-dir', type=Path, default=None)
    ap.add_argument('--building-anims-json', type=Path, default=None)
    ap.add_argument('--only', nargs='*', default=None)
    args = ap.parse_args()

    bldg_set: set[str] = set()
    if args.building_anims_json and args.building_anims_json.exists():
        bldg_set = set(json.loads(args.building_anims_json.read_text(encoding='utf-8')))

    batch_runner = make_esrgan_batch_runner(
        args.esrgan_bin,
        args.scratch_dir,
        model=args.model,
        gpurun=args.gpurun,
        slots_dir=args.slots_dir,
    )
    only_set = set(args.only) if args.only else None
    report = build_faithful_effects_hd(
        effects_dir=args.effects_dir,
        out_dir=args.out_dir,
        sr_batch_runner=batch_runner,
        building_layer_anims=bldg_set,
        only_ids=only_set,
    )
    args.report_json.parent.mkdir(parents=True, exist_ok=True)
    args.report_json.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({k: v for k, v in report.items() if k != 'effects'}, indent=2))


if __name__ == '__main__':
    main()
