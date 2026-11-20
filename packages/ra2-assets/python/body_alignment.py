"""Fixed-anchor body-page gate. Inputs stay outside Git; no fitting, baking or asset writes.

Compare a packed page with independent original-voxel black/white references.
A renderer reference supplies a geometry gate, never original-executable acceptance.
"""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image


def silhouette(alpha: np.ndarray, density: float, pivot: tuple[float, float]) -> dict:
    if density <= 0 or not np.isfinite(alpha).all():
        raise ValueError('Nonfinite alpha or invalid pixel density')
    mask = alpha >= 0.5
    yy, xx = np.nonzero(mask)
    if not len(xx):
        raise ValueError('Empty body silhouette')
    weights = np.where(mask, alpha, 0)
    y, x = np.indices(alpha.shape)
    mass = float(weights.sum())
    centroid = [(float((weights * (x + .5)).sum() / mass) - pivot[0]) / density,
                (float((weights * (y + .5)).sum() / mass) - pivot[1]) / density]
    bounds = [(float(xx.min()) - pivot[0]) / density, (float(yy.min()) - pivot[1]) / density,
              (float(xx.max() + 1) - pivot[0]) / density, (float(yy.max() + 1) - pivot[1]) / density]
    return dict(centroid=centroid, bounds=bounds, extent=[bounds[2]-bounds[0], bounds[3]-bounds[1]],
                area=float(mask.sum()) / density**2,
                clipped=bool(mask[0].any() or mask[-1].any() or mask[:, 0].any() or mask[:, -1].any()))


def compare(reference: dict, page: dict, max_centroid: float = 2, max_extent: float = .15) -> dict:
    delta = np.asarray(page['centroid']) - reference['centroid']
    extent = np.asarray(page['extent']) / reference['extent'] - 1
    edges = np.asarray(page['bounds']) - reference['bounds']
    failed = bool(np.linalg.norm(delta) > max_centroid or np.abs(extent).max() > max_extent or
                  reference['clipped'] or page['clipped'])
    return dict(reference=reference, page=page, centroid_delta=delta.tolist(),
                centroid_error=float(np.linalg.norm(delta)), extent_delta_fraction=extent.tolist(),
                edge_delta=edges.tolist(), area_ratio=page['area']/reference['area'],
                verdict='FAIL' if failed else 'PASS')


def reference_alpha(directory: Path, frame: dict, look: str) -> np.ndarray:
    stem = f"{frame['part']}_{frame['k']:03d}"
    images = []
    for suffix in ('k', 'w'):
        with Image.open(directory/look/f'{stem}_{suffix}.png') as image:
            images.append(np.asarray(image.convert('RGB'), dtype=np.float32))
    black, white = images
    if black.shape != white.shape:
        raise ValueError('Reference black/white dimensions differ')
    kb, wb = black[:8, :8].mean((0, 1)), white[:8, :8].mean((0, 1))
    if np.min(wb-kb) < 100:
        raise ValueError('Reference backgrounds cannot establish independent coverage')
    return np.clip(1-((white-black)/np.maximum(wb-kb, 1)).mean(-1), 0, 1)


def audit(manifest: Path, reference: Path, reference_kind: str) -> dict:
    model = json.loads(manifest.read_text())
    meta = json.loads((reference/'meta.json').read_text())
    look = 'eng' if 'eng' in meta['looks'] else 'engine'
    rows = meta['looks'][look]['frames']
    body = model['parts']['body']
    density = float(model['jacobian'][0][0])/30
    if density <= 0 or len(body['frames']) != model['frames']:
        raise ValueError('Invalid body density or missing frame')
    facings = [f['facing'] for f in body['frames']]
    if len(set(facings)) != model['frames'] or sorted(facings) != list(range(0, 256, model['facingStep'])):
        raise ValueError('Incomplete or duplicate facing coverage')
    with Image.open(manifest.parent/body['colour']) as image:
        atlas = np.asarray(image.convert('RGBA'))
    results = []
    for f in body['frames']:
        candidates = [r for r in rows if r['facing'] == f['facing'] and r['part'] in ('body', 'all')]
        if len(candidates) != 1:
            raise ValueError(f"Missing independent body reference facing {f['facing']}")
        ref = candidates[0]
        a = reference_alpha(reference, ref, look)
        rs = silhouette(a, float(meta['zoom']), tuple(ref.get('capture_origin', ref['origin'])))
        x, y, w, h = f['rect']
        if x < 0 or y < 0 or x+w > atlas.shape[1] or y+h > atlas.shape[0]:
            raise ValueError('Atlas frame outside the page')
        # Packed tight crops legitimately touch their edges: pad before the clip check.
        pa = np.pad(atlas[y:y+h, x:x+w, 3].astype(float)/255, 2)
        ps = silhouette(pa, density, (f['pivot'][0]-x+2, f['pivot'][1]-y+2))
        results.append(dict(facing=f['facing'], k=f['k'], **compare(rs, ps)))
    return dict(type=model['type'], manifest=str(manifest), reference=str(reference), reference_kind=reference_kind,
                manifest_sha256=hashlib.sha256(manifest.read_bytes()).hexdigest(),
                atlas_sha256=hashlib.sha256((manifest.parent/body['colour']).read_bytes()).hexdigest(),
                method='independent fixed object origin; no fitted translation/scale; body only; game pixels',
                thresholds=dict(centroid_px=2, extent_fraction=.15),
                geometry_gate='FAIL' if any(r['verdict']=='FAIL' for r in results) else 'PASS',
                native_acceptance='UNVERIFIED' if reference_kind!='native-framebuffer' else 'PIXEL_REVIEW_REQUIRED',
                facings=results)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--manifest', type=Path, required=True)
    p.add_argument('--reference', type=Path, required=True)
    p.add_argument('--reference-kind', choices=['renderer-reference', 'native-framebuffer'], required=True)
    p.add_argument('--out', type=Path, required=True)
    a = p.parse_args()
    try:
        report = audit(a.manifest, a.reference, a.reference_kind)
    except (ValueError, KeyError, FileNotFoundError) as error:
        report = dict(geometry_gate='UNVERIFIED', error=str(error))
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(report, indent=2)+'\n')
    raise SystemExit(0 if report['geometry_gate']=='PASS' else 1)


if __name__ == '__main__':
    main()
