#!/usr/bin/env python3
"""Asset-free inventory analyzer for skirmish animations, particles, and projectiles.

Reads an extracted effects sidecar (`effects.json`) and optional `effects-hd.json`
plus rules/art reference metadata, classifying every entry by skirmish reachability,
blend/translucency mode, palette/remap requirements, 1x pixel area, and byte-identical
sprite reuse groups so faithful HD upscaling packs each distinct sequence once.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path
import numpy as np
from PIL import Image


ENGINE_HARDCODED_ANIMS: frozenset[str] = frozenset({
    "OREGATH",
    "ELECTRO",
    "V3TAKOFF",
    "V3TRAIL",
    "NUKEBALL",
    "S_BANG16",
    "S_BANG24",
    "S_BRNL20",
    "S_BRNL30",
    "S_BRNL40",
    "S_TUMU22",
    "S_TUMU30",
    "S_TUMU42",
    "SCHPDEPL",
    "WAKE2",
    "INFDIE",
    "PSIWARN",
    "HEALONE",
    "MLTIMISL",
    "CARYLAND",
    "DROPLAND",
})


def describe_blend(entry: dict) -> str:
    """Human-readable native YR blitter blend mode from EffectAnim / EffectParticle flags."""
    parts: list[str] = []
    if entry.get("translucent"):
        parts.append("translucent-staged")
    trans = int(entry.get("translucency") or 0)
    if trans in (25, 50, 75):
        parts.append(f"translucency-{trans}")
    if not parts:
        parts.append("opaque")
    if entry.get("flat"):
        parts.append("flat")
    if entry.get("shadow"):
        parts.append("shadow")
    return "+".join(parts)


def sequence_digest(
    pages: dict[int, np.ndarray],
    sprite: dict,
    start: int = 0,
    count: int | None = None,
) -> dict:
    """Compute 1x frame metrics, remap usage (indices 16..31), and content hash."""
    frames = sprite["frames"] if count is None else sprite["frames"][start : start + count]
    digest = hashlib.sha256()
    max_w = max_h = crop_area = opaque_px = remap_px = non_empty = 0
    for frame in frames:
        x, y, w, h = frame["rect"]
        digest.update(json.dumps([w, h, frame["offset"]]).encode("utf-8"))
        if w > 0 and h > 0:
            non_empty += 1
            max_w = max(max_w, w)
            max_h = max(max_h, h)
            crop_area += w * h
            arr = pages[frame.get("page", 0)][y : y + h, x : x + w]
            digest.update(arr.tobytes())
            opaque_px += int((arr > 0).sum())
            remap_px += int(((arr >= 16) & (arr <= 31)).sum())
    return {
        "iterFrames": len(frames),
        "totalFrames": len(sprite["frames"]),
        "nonEmptyFrames": non_empty,
        "maxSize": [max_w, max_h],
        "cropArea1x": crop_area,
        "opaquePx1x": opaque_px,
        "remapPx16_31": remap_px,
        "hash": digest.hexdigest()[:16],
    }


def load_indexed_pages(effects_dir: Path, effects_data: dict) -> dict[int, np.ndarray]:
    pages: dict[int, np.ndarray] = {}
    for index, atlas in enumerate(effects_data.get("spriteAtlases", [])):
        with Image.open(effects_dir / atlas["file"]) as im:
            arr = np.asarray(im)
            pages[index] = arr[..., 0] if arr.ndim == 3 else arr
    return pages


def analyze_effects_sidecar(
    effects_dir: Path,
    *,
    hd_json_path: Path | None = None,
    refs_map: dict[str, list[dict]] | None = None,
    faithful_preset: bool = True,
) -> dict:
    """Summarize skirmish animations, particles, bullets, HD coverage, and reuse groups."""
    effects_data = json.loads((effects_dir / "effects.json").read_text(encoding="utf-8"))
    hd_anims: dict = {}
    if hd_json_path and hd_json_path.is_file():
        hd_anims = json.loads(hd_json_path.read_text(encoding="utf-8")).get("anims", {})
    pages = load_indexed_pages(effects_dir, effects_data)
    refs_map = refs_map or {}

    anims: list[dict] = []
    particles: list[dict] = []
    bullets: list[dict] = []
    reuse_groups: dict[str, list[str]] = defaultdict(list)

    for anim_id, anim in sorted(effects_data.get("anims", {}).items()):
        refs = refs_map.get(anim_id, [])
        only_bldg = bool(refs) and all(r.get("ctx") == "building.layer" for r in refs)
        sp = anim["sprite"]
        sid = sp if isinstance(sp, str) else (sp.get("temperate") or next(iter(sp.values())))
        stats = sequence_digest(pages, effects_data["sprites"][sid], anim["start"], anim["frameCount"])
        in_hd = anim_id in hd_anims
        drawn_from_hd = only_bldg or (in_hd and not faithful_preset)
        if not only_bldg and stats["cropArea1x"] > 0:
            reuse_groups[f"{anim['palette']}:{stats['hash']}"].append(anim_id)
        anims.append({
            "id": anim_id,
            "onlyBuildingLayer": only_bldg,
            "skirmishReachable": (bool(refs) or anim_id in ENGINE_HARDCODED_ANIMS or not refs_map) and not only_bldg,
            "palette": anim["palette"],
            "blend": describe_blend(anim),
            "inEffectsHd": in_hd,
            "drawnFromOriginalPixels": not drawn_from_hd,
            **stats,
        })

    for part_id, part in sorted(effects_data.get("particles", {}).items()):
        sid = part["sprite"]
        stats = sequence_digest(pages, effects_data["sprites"][sid])
        if stats["cropArea1x"] > 0:
            reuse_groups[f"{part['palette']}:{stats['hash']}"].append(f"particle:{part_id}")
        particles.append({
            "id": part_id,
            "sprite": sid,
            "palette": part["palette"],
            "blend": describe_blend(part),
            "drawnFromOriginalPixels": True,
            **stats,
        })

    for bul_id, bul in sorted(effects_data.get("bullets", {}).items()):
        if "voxel" in bul:
            bullets.append({
                "id": bul_id,
                "kind": "voxel",
                "drawnFromOriginalPixels": False,
            })
            continue
        sp = bul["sprite"]
        sid = sp if isinstance(sp, str) else next(iter(sp.values()))
        stats = sequence_digest(pages, effects_data["sprites"][sid])
        bullets.append({
            "id": bul_id,
            "kind": "shp",
            "palette": bul["palette"],
            "rotates": bool(bul.get("rotates")),
            "blend": describe_blend(bul),
            "drawnFromOriginalPixels": True,
            **stats,
        })

    duplicates = {k: v for k, v in sorted(reuse_groups.items()) if len(v) > 1}
    return {
        "anims": anims,
        "particles": particles,
        "bullets": bullets,
        "reuseGroups": duplicates,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--effects", type=Path, required=True, help="directory containing effects.json")
    parser.add_argument("--effects-hd", type=Path, help="optional path to effects-hd.json")
    parser.add_argument("--out", type=Path, required=True, help="output JSON path")
    args = parser.parse_args(argv)
    result = analyze_effects_sidecar(args.effects, hd_json_path=args.effects_hd)
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
