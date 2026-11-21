import { dot, float, max, mix, pow, sRGBTransferOETF, smoothstep, vec3 } from 'three/tsl';
import type { ShaderNode } from '../tsl';

/**
 * Display match for vehicle pages with baked form light (`VoxelProjectionManifest.shading: 'baked'`).
 *
 * Such a page is a finished picture: its tones are fitted to the original sprite as displayed (paint lightness,
 * near-white share) and its glints are rolled off into the 8-bit range. The enhanced look then treated it like unlit
 * art: clipped at white, multiplied in linear light by the hour's flat-ground fill, the ground tone's object gain,
 * the cloud shade and the vehicle finish (exposure and a top gain of 0.75 that was calibrated on the earlier
 * image-model redraws, whose decks were as bright as their sides), and warmed by the grade's highlight tint. Measured
 * on frozen same-camera native / HD pairs with whole-unit masks (16 staged vehicles of 8 types on XMP27T8): the mean
 * was 0.95 of the original's, but the 99th percentile stopped at luma 229 against 253, no pixel reached 245
 * (original: 6 %), and the brightest 3 % were cream (238, 226, 212) against (252, 251, 249).
 *
 * The match changes the unit path only (terrain, sprites, buildings and the display grade are untouched):
 * - the vehicle finish's exposure and top gain do not apply to these pages (the grade-balance share still does);
 * - `pageDisplayGain` cancels the hour's flat-fill deficit in daylight (the page carries its own sun);
 * - `pageHighlight` gives the page's near-white texels (clipped glints) headroom, so they still reach white after the
 *   cloud shade and the tone shoulder;
 * - `untintHighlight` divides the grade's highlight tint out of the unit's highlights (like vehicleGradeBalance does
 *   for the balance), and `withinDisplay` keeps the result at or below display white (no bloom from paint).
 * The cell's light level, lamps, night, scene events, cloud shade, local lights and the per-object tint still apply.
 */

const W = [0.2126, 0.7152, 0.0722] as const;
const luma = (c: readonly [number, number, number]): number => W[0] * c[0] + W[1] * c[1] + W[2] * c[2];

/** Linear headroom given to page white (1 + this at display white, nothing below the knee). */
export const PAGE_HEADROOM = 0.5;
/** Display (sRGB) luma where the headroom starts and where it is complete. */
export const PAGE_HEADROOM_KNEE = [0.82, 1] as const;
/** Largest daylight gain: a look that lets late hours dim the scene further keeps that mood on vehicles too. */
export const PAGE_DAY_GAIN_MAX = 1.25;
/** Share of the display grade's highlight tint that baked vehicle pages keep (0: divided out). */
export const PAGE_HIGHLIGHT_TINT = 0;
/** The display grade works on gamma-2.2 luma (post.ts GRADE_GAMMA). */
const GRADE_GAMMA = 2.2;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const oetf = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.max(v, 0) ** (1 / 2.4) - 0.055);

/**
 * The gain that cancels the hour's flat-fill deficit in daylight. `flatDisplay` is the displayed colour of white
 * flat-lit art (scene fill x exposure, linear: 0.92 at the cinematic look's 16:30) and `night` the night weight, where
 * the scene's darkness is the presentation and nothing is cancelled. The ground tone's own object gain (lush2: 0.95)
 * is left in place: with it cancelled too, the 16 staged units averaged 1.047 of the original's mean on XMP27T8.
 */
export function pageDisplayGain(flatDisplay: readonly [number, number, number], night: number): number {
  const day = Math.min(PAGE_DAY_GAIN_MAX, Math.max(1, 1 / Math.max(1e-6, luma(flatDisplay))));
  return day ** (1 - Math.min(1, Math.max(0, night)));
}

/** CPU twin of pageHighlight: `rgb` is the level-scaled page colour (linear, clipped at white). */
export function pageHighlightRgb(
  rgb: readonly [number, number, number],
  headroom = PAGE_HEADROOM,
): [number, number, number] {
  const display = luma([oetf(rgb[0]), oetf(rgb[1]), oetf(rgb[2])]);
  const gain = 1 + headroom * smooth(PAGE_HEADROOM_KNEE[0], PAGE_HEADROOM_KNEE[1], display);
  return [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain];
}

/** Headroom for a page's near-white texels (see the module comment); `colour` is linear and clipped at white. */
export function pageHighlight(colour: ShaderNode, headroom: ShaderNode): ShaderNode {
  const display: ShaderNode = dot(sRGBTransferOETF(colour.max(0)) as ShaderNode, vec3(...W));
  return colour.mul(float(1).add(headroom.mul(smoothstep(PAGE_HEADROOM_KNEE[0], PAGE_HEADROOM_KNEE[1], display))));
}

/**
 * Per-channel highlight tint the unit path divides out: the grade's tint normalised to keep grey's luminance (as the
 * grade does), reduced to the share that is NOT kept and to the grade's share of the display. White = nothing.
 */
export function highlightUntintGains(
  tint: readonly [number, number, number],
  keep: number,
  gradeWeight: number,
): [number, number, number] {
  const positive = tint.map((v) => Math.max(0, v)) as [number, number, number];
  const level = luma(positive);
  const share = (1 - Math.min(1, Math.max(0, keep))) * Math.min(1, Math.max(0, gradeWeight));
  if (!(level > 1e-6) || share <= 0) return [1, 1, 1];
  return positive.map((v) => 1 + (v / level - 1) * share) as [number, number, number];
}

/**
 * CPU twin of untintHighlight. `rgb` is the unit's finished colour before the scene exposure, `exposure` the scene
 * exposure and `gains` highlightUntintGains: each channel is divided by the tint the grade will apply at this
 * pixel's display luminance (weight: gamma-2.2 luma squared, as in post.ts), keeping the pixel's luminance.
 */
export function untintHighlightRgb(
  rgb: readonly [number, number, number],
  exposure: readonly [number, number, number],
  gains: readonly [number, number, number],
): [number, number, number] {
  const shown = rgb.map((v, i) => Math.min(1, Math.max(0, v * exposure[i]!))) as [number, number, number];
  const weight = Math.min(1, Math.max(0, luma(shown))) ** (2 / GRADE_GAMMA);
  const out = rgb.map((v, i) => v / (1 + (gains[i]! - 1) * weight)) as [number, number, number];
  const before = luma([rgb[0] * exposure[0], rgb[1] * exposure[1], rgb[2] * exposure[2]]);
  const after = luma([out[0] * exposure[0], out[1] * exposure[1], out[2] * exposure[2]]);
  const scale = after > 1e-6 ? before / after : 1;
  return [out[0] * scale, out[1] * scale, out[2] * scale];
}

/** Divide the grade's highlight tint out of a unit's finished colour (see untintHighlightRgb); `amount` 0 = off. */
export function untintHighlight(
  colour: ShaderNode,
  exposure: ShaderNode,
  gains: ShaderNode,
  amount: ShaderNode,
): ShaderNode {
  const weights = vec3(...W);
  const exposed: ShaderNode = colour.mul(exposure);
  const weight: ShaderNode = pow(dot(exposed.clamp(0, 1), weights).clamp(0, 1), 2 / GRADE_GAMMA);
  const cleared: ShaderNode = colour.div(mix(vec3(1), gains, weight.mul(amount)));
  const scale: ShaderNode = dot(exposed, weights).div(max(dot(cleared.mul(exposure), weights), 1e-6));
  return cleared.mul(mix(float(1), scale, amount));
}

/** CPU twin of withinDisplay. */
export function withinDisplayRgb(
  rgb: readonly [number, number, number],
  exposure: readonly [number, number, number],
): [number, number, number] {
  const peak = Math.max(rgb[0] * exposure[0], rgb[1] * exposure[1], rgb[2] * exposure[2]);
  const scale = Math.min(1, 1 / Math.max(peak, 1e-6));
  return [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale];
}

/**
 * Keep a matched page inside the display range, hue kept: the headroom exists to survive the shade, not to exceed
 * white, and anything above white would feed the bloom (a glow over the hull and the ground round it: +9 % on the
 * unit mean at headroom 0.6 in the XMP27T8 pairs). `amount` 0 = off.
 */
export function withinDisplay(colour: ShaderNode, exposure: ShaderNode, amount: ShaderNode): ShaderNode {
  const exposed: ShaderNode = colour.mul(exposure);
  const peak: ShaderNode = max(max(exposed.r, exposed.g), exposed.b);
  return colour.mul(mix(float(1), float(1).div(max(peak, 1)), amount));
}
