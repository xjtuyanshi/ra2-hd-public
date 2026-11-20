import { clamp, exp, float, max, mix, smoothstep } from 'three/tsl';
import type { ShaderNode } from './tsl';

/**
 * Anti-aliased magnification of pixel-art masks and colours: the shader halves (with CPU twins for the tests) that
 * the sprite shader uses under `hd-spriteaa=1` (ra2/sprites.ts). Nothing here knows a game: a mask is any per-texel
 * occupancy, a colour any per-texel value.
 *
 * Why: a 1x art mask magnified 2.5-3.7x shows its stair steps (a 2:1 diagonal as 5 x 2.5 device-pixel steps at the
 * owner's view). The quadratic B-spline coverage over the 3x3 texels (the default) only rounds the steps' corners: its
 * 0.5 iso-line still swings by 0.31 texel on a 2:1 edge and 0.57 on a 4:1 edge. A Gaussian of sigma 1.2 over 5x5
 * texels brings that to 0.11 and 0.28 (straight to the eye), but would erase one-texel lines and slits; where the two
 * disagree strongly (thin parts, sharp corners) the narrow coverage stands (hybridCoverage). The iso-line is then
 * drawn with a one-screen-pixel ramp (isoAlpha) instead of a ramp of fixed texel width, so the edge is as crisp at 3.7x
 * as at 2.5x.
 */

/** Gaussian sigma (texels) of the wide coverage; 5x5 taps (radius 2) hold 99 % of its weight at any sub-texel phase. */
export const WIDE_COVERAGE_SIGMA = 1.2;
/** Tap offsets of the wide coverage on each axis. */
export const WIDE_COVERAGE_TAPS = [-2, -1, 0, 1, 2] as const;
/** |narrow - wide| from which the narrow coverage starts to take over, and fully has. */
export const HYBRID_FROM = 0.12;
export const HYBRID_TO = 0.3;
/** Coverage slope across an iso-line, per texel: quadratic B-spline of a step (0.75), and the wide Gaussian's. */
export const NARROW_SLOPE = 0.75;
export const WIDE_SLOPE = 1 / (WIDE_COVERAGE_SIGMA * Math.sqrt(2 * Math.PI));

/** Gaussian tap weight at signed distance `d` (texels) from the sample point. */
export function wideWeightNode(d: ShaderNode): ShaderNode {
  return exp(d.mul(d).mul(-1 / (2 * WIDE_COVERAGE_SIGMA * WIDE_COVERAGE_SIGMA)));
}

/** Blend weight of the narrow coverage: 0 where both agree (straight edges), 1 on thin parts and sharp corners. */
export function hybridWeightNode(narrow: ShaderNode, wide: ShaderNode): ShaderNode {
  return smoothstep(HYBRID_FROM, HYBRID_TO, narrow.sub(wide).abs());
}

/** The coverage field whose 0.5 iso-line is the silhouette: the wide one, the narrow one on thin parts. */
export function hybridCoverageNode(narrow: ShaderNode, wide: ShaderNode): ShaderNode {
  return mix(wide, narrow, hybridWeightNode(narrow, wide));
}

/** Slope (per texel) of the hybrid field across its iso-line, for isoAlphaNode. */
export function hybridSlopeNode(narrow: ShaderNode, wide: ShaderNode): ShaderNode {
  return mix(float(WIDE_SLOPE), float(NARROW_SLOPE), hybridWeightNode(narrow, wide));
}

/**
 * Alpha of a coverage `field` (0..1) whose 0.5 iso-line is the edge: a ramp one screen pixel wide across it.
 * `slope` is the field's change per texel across the edge, `pixelsPerTexel` the screen magnification.
 */
export function isoAlphaNode(field: ShaderNode, slope: ShaderNode, pixelsPerTexel: ShaderNode): ShaderNode {
  return clamp(field.sub(0.5).mul(pixelsPerTexel).div(max(slope, 1e-3)).add(0.5), 0, 1);
}

/**
 * "Sharp bilinear" phase: the fraction `f` (0..1 between two texel centres) pushed to 0 or 1 except within half a
 * screen pixel of the texel boundary, so magnified texels keep flat interiors and get a one-pixel blend between them
 * instead of a hard step (nearest) or a smear across the whole texel (bilinear). At or below 1:1 it is bilinear.
 */
export function sharpPhaseNode(f: ShaderNode, pixelsPerTexel: ShaderNode): ShaderNode {
  return clamp(
    f
      .sub(0.5)
      .mul(max(pixelsPerTexel, float(1)))
      .add(0.5),
    0,
    1,
  );
}

// CPU twins (tests and offline checks): same formulas as the nodes above.

export function wideWeight(d: number): number {
  return Math.exp((-d * d) / (2 * WIDE_COVERAGE_SIGMA * WIDE_COVERAGE_SIGMA));
}

function smoothstepCpu(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

export function hybridCoverage(narrow: number, wide: number): number {
  const w = smoothstepCpu(HYBRID_FROM, HYBRID_TO, Math.abs(narrow - wide));
  return wide + (narrow - wide) * w;
}

export function isoAlpha(field: number, slope: number, pixelsPerTexel: number): number {
  return Math.min(1, Math.max(0, ((field - 0.5) * pixelsPerTexel) / Math.max(slope, 1e-3) + 0.5));
}

export function sharpPhase(f: number, pixelsPerTexel: number): number {
  return Math.min(1, Math.max(0, (f - 0.5) * Math.max(pixelsPerTexel, 1) + 0.5));
}

/** Occupancy of texel (x, y) of a mask; outside the mask counts as empty. */
export type MaskAt = (x: number, y: number) => number;

/** Quadratic B-spline coverage over the 3x3 texels around (x, y) (texel centres at k + 0.5), as the shader's taps. */
export function narrowCoverage(mask: MaskAt, x: number, y: number): number {
  const kx = Math.floor(x);
  const ky = Math.floor(y);
  const tx = x - kx - 0.5;
  const ty = y - ky - 0.5;
  const w = (o: number, t: number) => (o === 0 ? 0.75 - t * t : o < 0 ? 0.5 * (0.5 - t) ** 2 : 0.5 * (0.5 + t) ** 2);
  let sum = 0;
  for (let oy = -1; oy <= 1; oy++)
    for (let ox = -1; ox <= 1; ox++) sum += w(ox, tx) * w(oy, ty) * mask(kx + ox, ky + oy);
  return sum;
}

/** Gaussian coverage over the 5x5 texels around (x, y), normalised by the weight of all 25 taps. */
export function wideCoverage(mask: MaskAt, x: number, y: number): number {
  const kx = Math.floor(x);
  const ky = Math.floor(y);
  let sum = 0;
  let total = 0;
  for (const oy of WIDE_COVERAGE_TAPS) {
    for (const ox of WIDE_COVERAGE_TAPS) {
      const w = wideWeight(kx + ox + 0.5 - x) * wideWeight(ky + oy + 0.5 - y);
      sum += w * mask(kx + ox, ky + oy);
      total += w;
    }
  }
  return sum / total;
}
