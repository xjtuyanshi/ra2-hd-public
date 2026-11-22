import type { HdSettings } from '../HdRenderer';
import type { AliveOptions } from '../livingWorld';
import { applyLush2, lush2Defaults, type Lush2MappingOptions, type Lush2Values } from './lush2Tone';
import type { ToneStyle } from './moistTone';

/**
 * Map-mood policy (`?hd-mood=map|legacy`, default `map`).
 *
 * The approved temperate look (`cinematic` + `lush2` + `deep` clouds) was tuned on sunlit neutral-tinted maps such as
 * XMP27T8 (Ambient 1, RGB 1/1/1). Applied unchanged to every scenario it overrides two kinds of authored [Lighting]:
 * - Snow theatre maps (XMP32S8 0.87/1/1.1, XMP26S6 0.87/1/1.25) are cold and overcast in the original. Legacy snow
 *   `snowWhite: 1, snowLift: 1.8` bleached cyan snow to neutral white and lifted objects by +20 % in linear light,
 *   while `whiteAdapt: 0.85`, `gradeHighlightTint: [1.15, 1, 0.85]`, sprite sun relighting, sun-stretched shadows and
 *   cumulus cloud patches turned an overcast polar map into a warm sunny afternoon.
 * - Strongly tinted maps (XDeath 1.09/0.8/0.49, C1A01MD 0.5/0.6/1.0, XPotomac 1/1/0.62) had their [Lighting] tint
 *   weakened by `mapTintAdapt: 0.3`, cool grade shadow/balance tints, and `lush2` evaluating its grass hue rotation on
 *   the unlit terrain composite (turning XDeath's orange dusk grass back toward green: R/G 1.05 vs 1.34 original).
 *
 * `map` derives those look and lush2 parameters from the map's theatre and [Lighting] RGB:
 * - Neutral and near-neutral non-snow maps (`mapTintSpan <= 0.16`, covering XMP27T8 0.00, Unrepent 0.05, RiverRam 0.10,
 *   Transylv 0.10, XMP01T4 0.11, MoonPatr 0.15) take zero weight and stay bit-for-bit identical to `legacy`.
 * - Snow maps raise the faithful display knee to 0.92 (SNOW_FAITHFUL_KNEE below): the default 0.8 shoulder flattened
 *   the near-white snow (live XMP32S8 pairs: p99 luma 245 -> 237, blue 253 -> 243).
 * - Snow maps keep their authored [Lighting] hue (`snowWhite: 0`, `snowLift: 1`, `whiteAdapt: 1`, `mapTintAdapt: 0`,
 *   neutral grade tints), overcast diffuse sky (no cloud blotches, no directional sun relight or stretched sun shadows)
 *   and temperate-matched vehicle brightness (`grassLight: 0.9`, `objectShare: 0.5`, calm contrast), while keeping
 *   `hour = 16.5` (`night = 0.0667`) so the approved polar `clearWater` look, AO, clarity and sharpness stay intact.
 * - Tinted non-snow maps smoothly relax `mapTintAdapt`, grade tints/saturation, and `lush2`'s unlit-grass hue rotation
 *   across `span` 0.16..0.35 so grass, dirt and cliffs all retain the map's [Lighting] mood.
 */

/**
 * Knee of the snow theatre (HdSettings.faithfulKnee; post.ts faithfulToneMap). Snow ground is nearly all above the
 * default knee: the original's open snow has its blue channel at sRGB 250-255 and green at 230-245 (XMP32S8, live
 * pairs), so the default shoulder scaled every snow pixel by about 0.94 and compressed the drifts (p99 luma 245 -> 237,
 * mid-scale texture -8 %). 0.92 (sRGB ~244) keeps the snow's own values and texture up to there; the curve stays
 * <= identity, so nothing becomes brighter than the art.
 */
export const SNOW_FAITHFUL_KNEE = 0.92;

export const MAP_MOOD_MODES = ['map', 'legacy'] as const;
export type MapMoodMode = (typeof MAP_MOOD_MODES)[number];

export interface MapMoodLighting {
  ambient?: number;
  red: number;
  green: number;
  blue: number;
  ground?: number;
  level?: number;
}

/** Span thresholds `(max - min) / max` separating neutral maps (<= 0.16) from authored colour-tinted maps (>= 0.35). */
export const MAP_TINT_SPAN_RANGE = [0.16, 0.35] as const;

export function parseMapMood(value: string | null | undefined): MapMoodMode {
  if (value === 'legacy' || value === 'off' || value === '0') return 'legacy';
  return 'map';
}

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const lerp = (a: number, b: number, t: number): number => (t <= 0 ? a : t >= 1 ? b : a + (b - a) * t);

const lerp3 = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] =>
  t <= 0 ? [...a] : t >= 1 ? [...b] : [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/** Relative spread `(max - min) / max` of a map's [Lighting] RGB channels (0 for neutral 1/1/1). */
export function mapTintSpan(lighting: Pick<MapMoodLighting, 'red' | 'green' | 'blue'> | null | undefined): number {
  if (!lighting) return 0;
  const { red, green, blue } = lighting;
  if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)) return 0;
  const hi = Math.max(red, green, blue);
  if (hi <= 1e-6) return 0;
  const lo = Math.max(0, Math.min(red, green, blue));
  return Math.min(1, Math.max(0, (hi - lo) / hi));
}

/** Smooth 0..1 weight for authored map tints; exact 0 on XMP27T8, RiverRam, Transylv, Unrepent and XMP01T4. */
export function mapTintWeight(lighting: Pick<MapMoodLighting, 'red' | 'green' | 'blue'> | null | undefined): number {
  return smooth(MAP_TINT_SPAN_RANGE[0], MAP_TINT_SPAN_RANGE[1], mapTintSpan(lighting));
}

/** Map-derived `Lush2Values` and mapping options (`legacy` or neutral temperate returns the exact defaults). */
export function mapMoodLush2(
  theater: string | undefined,
  lighting?: MapMoodLighting | null,
  mode: MapMoodMode = 'map',
): { values: Lush2Values; mapping?: Lush2MappingOptions } {
  const base = lush2Defaults(theater);
  if (mode === 'legacy') return { values: base };
  if (theater === 'snow') {
    return {
      values: {
        ...base,
        // Keep the snow's authored [Lighting] hue and brightness (no whitening, no 1.8x lift, no cumulus blotches).
        snowLift: 1,
        snowBlue: 0,
        cover: 0,
        shadeDepth: 0,
        // Match temperate's object grade factor (mix(1, 0.9, 0.5) = 0.95); ground skips grassLight when p.snow = 1.
        grassLight: 0.9,
      },
      // snowWhite 0 preserves the map's cyan/blue/warm cast; neutralGradeLuma 4 bypasses the 0.8 snow shoulder.
      mapping: { snowWhite: 0, neutralGradeLuma: 4 },
    };
  }
  if (theater === 'lunar') return { values: base };
  const w = mapTintWeight(lighting);
  if (w <= 0) return { values: base };
  return {
    values: {
      ...base,
      grassLight: lerp(base.grassLight, 0.98, w),
      grassHue: lerp(base.grassHue, 0, w),
      shadeHue: lerp(base.shadeHue, 0, w),
      grassChroma: lerp(base.grassChroma, 1, w),
      shadeChroma: lerp(base.shadeChroma, 1.08, w),
      gold: lerp(base.gold, 0, w),
      treeBlend: lerp(base.treeBlend, 0, w),
    },
  };
}

/** Adapt enhanced-look `HdSettings` in place to the map's theatre and [Lighting] mood; exact no-op when weight is 0. */
export function applyMapMoodLook(
  settings: HdSettings,
  theater: string | undefined,
  lighting?: MapMoodLighting | null,
  mode: MapMoodMode = 'map',
  enhancedLook = true,
): void {
  if (mode === 'legacy' || !enhancedLook || theater === 'lunar') return;
  if (theater === 'snow') {
    // Keep hour 16.5 (night 0.0667) for clearWater's polar dayLift, but balance flat light to neutral overcast sky.
    settings.whiteAdapt = 1;
    settings.adaptExposure = 0.96;
    settings.mapTintAdapt = 0;
    settings.sunPath = 'fixed';
    settings.relight = 0;
    settings.sunGain = 1;
    settings.lightContrast = 1;
    settings.specular = 0.15;
    settings.aoPower = 1.25;
    settings.shadowFollow = 0;
    settings.shadowLength = 1;
    settings.shadowDarkness = 1;
    settings.contactShade = 1;
    settings.gradeBalance = [1, 1, 1];
    settings.gradeShadowTint = [1, 1, 1];
    settings.gradeHighlightTint = [1, 1, 1];
    settings.gradeContrast = 0.06;
    settings.gradePivotLift = 0;
    settings.gradeSaturation = 1;
    // Snow ground lies almost wholly above the default display knee; keep its own values and drift texture (post.ts).
    settings.faithfulKnee = SNOW_FAITHFUL_KNEE;
    return;
  }
  const w = mapTintWeight(lighting);
  if (w <= 0) return;
  settings.mapTintAdapt = lerp(settings.mapTintAdapt, 0, w);
  settings.whiteAdapt = lerp(settings.whiteAdapt, 1, w);
  settings.gradeBalance = lerp3(settings.gradeBalance, [1, 1, 1], w);
  settings.gradeShadowTint = lerp3(settings.gradeShadowTint, [1, 1, 1], w);
  settings.gradeHighlightTint = lerp3(settings.gradeHighlightTint, [1, 1, 1], w);
  settings.gradeSaturation = lerp(settings.gradeSaturation, 1, w);
}

export interface ApplyMapMoodOptions {
  theater: string | undefined;
  lighting?: MapMoodLighting | null;
  mode?: MapMoodMode;
  enhancedLook?: boolean;
  toneStyle?: ToneStyle;
  baseAlive?: AliveOptions;
  toneAlive?: AliveOptions | null;
}

/**
 * Apply map-mood adjustments to `settings` (after `applyLookPreset` and `applyMoistTone`) and return the effective
 * `AliveOptions` to pass to `HdRenderer.setAlive`, or `null` when neither tone nor snow mood overrides `baseAlive`.
 */
export function applyMapMood(settings: HdSettings, options: ApplyMapMoodOptions): AliveOptions | null {
  const mode = options.mode ?? 'map';
  // A mood switch re-applies onto restored settings that may still carry the snow knee (Object.assign keeps keys).
  delete settings.faithfulKnee;
  if (mode === 'legacy') return options.toneAlive ?? null;
  const toneStyle = options.toneStyle ?? 'off';
  // Legacy moist1..3 and lush styles carry their own per-theatre grade tables; mapMood adapts the default look + lush2/off.
  if (toneStyle === 'off' || toneStyle === 'lush2') {
    applyMapMoodLook(settings, options.theater, options.lighting, mode, options.enhancedLook ?? true);
  }
  if (toneStyle === 'lush2') {
    const lush = mapMoodLush2(options.theater, options.lighting, mode);
    const alive = applyLush2(settings, options.theater, lush.values, lush.mapping);
    return options.theater === 'snow' ? { ...alive, clouds: false, cloud: 0 } : alive;
  }
  if (options.theater === 'snow' && options.baseAlive?.clouds) {
    return { ...options.baseAlive, clouds: false, cloud: 0 };
  }
  return options.toneAlive ?? null;
}
