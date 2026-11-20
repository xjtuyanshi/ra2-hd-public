# Vehicle body alignment gate

Every new body-page bake must run this gate before visual or delivery acceptance. A packer's
registration IoU against its own mesh is insufficient: use an independent original-voxel
reference at the same facing, object origin and camera Jacobian. Keep all player-derived
images and reports outside Git. The gate reads inputs and writes only its requested report.

```sh
python3 packages/ra2-assets/python/body_alignment.py \
  --manifest "$PAGE_MANIFEST" --reference "$ORIGINAL_REFERENCE" \
  --reference-kind renderer-reference --out "$ALIGNMENT_REPORT"
python3 -m unittest discover -s packages/ra2-assets/python -p test_body_alignment.py
```

The reference directory contains `meta.json` and `eng/` (or `engine/`) black/white
`<part>_<k>_k.png` / `_w.png` captures. Metadata supplies zoom, facing, part, origin
and optional expanded-frame `capture_origin`. The page manifest supplies the actual atlas,
frame rects, pivots and Jacobian. All declared facings are required; missing, duplicate,
empty, nonfinite or clipped references fail acceptance.

Compare at fixed object origins without fitting translation or scale. Report body centroid,
bounds, width/height and area in game pixels for every facing. The initial geometry gate
limits centroid displacement to 2 pixels and each extent change to 15 percent. These are
explicit diagnostic limits, not a claim that the owner approved the appearance. Changing
a limit requires a stated geometric reason rather than fitting away a failed result.

Renderer references establish a geometry diagnostic only. They do not establish the original
executable's rendered footprint, turret articulation, projectile timing, shadows, selection
UI, slopes or camera motion. Original-executable captures and visual review remain required.
`--reference-kind native-framebuffer` labels supplied native provenance; it does not certify
that provenance or turn the geometry result into automatic live acceptance.

Do not move native impact coordinates to hide a failed body gate. Correct the bake's hull
pivot, uniform scale, dimensions or height, then repeat all facings and actual impact review.
Existing farms are immutable; use a new output when an approved correction is baked.
