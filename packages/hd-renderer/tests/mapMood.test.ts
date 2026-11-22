import { describe, expect, it } from 'vitest';
import { applyLookPreset, DEFAULT_SETTINGS, type HdSettings } from '../src/HdRenderer';
import { ALIVE_DEFAULTS, type AliveOptions } from '../src/livingWorld';
import { cloudToneRgb } from '../src/cloudTone';
import { cinematicGradeRgb, faithfulCurve, faithfulToneMapRgb } from '../src/post';
import { applyMoistTone } from '../src/ra2/moistTone';
import {
  applyMapMood,
  mapMoodLush2,
  mapTintSpan,
  mapTintWeight,
  parseMapMood,
  SNOW_FAITHFUL_KNEE,
  type MapMoodLighting,
  type MapMoodMode,
} from '../src/ra2/mapMood';

const eotf = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const oetf = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const linear = (rgb: readonly [number, number, number]): [number, number, number] => [
  eotf(rgb[0] / 255),
  eotf(rgb[1] / 255),
  eotf(rgb[2] / 255),
];
const display = (rgb: readonly [number, number, number]): [number, number, number] => [
  oetf(Math.max(0, rgb[0])) * 255,
  oetf(Math.max(0, rgb[1])) * 255,
  oetf(Math.max(0, rgb[2])) * 255,
];
const luma = (rgb: readonly [number, number, number]) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];

function buildSetup(
  theater: string,
  lighting: MapMoodLighting,
  mode: MapMoodMode,
  preset: 'cinematic' | 'faithful' = 'cinematic',
  toneStyle: 'lush2' | 'off' = 'lush2',
): { settings: HdSettings; alive: AliveOptions } {
  const settings: HdSettings = { ...DEFAULT_SETTINGS };
  applyLookPreset(settings, preset);
  const baseAlive: AliveOptions = { ...ALIVE_DEFAULTS, clouds: true, preset: 'deep', cloud: 0.4 };
  const toneAlive = applyMoistTone(settings, theater, toneStyle);
  const alive =
    applyMapMood(settings, {
      theater,
      lighting,
      mode,
      enhancedLook: preset === 'cinematic',
      toneStyle,
      baseAlive,
      toneAlive,
    }) ?? baseAlive;
  return { settings, alive };
}

describe('RA2 map-derived look mood', () => {
  it('defaults to map mode and switches to legacy only on explicit off/legacy values', () => {
    for (const v of [undefined, null, '', 'map', '1', 'on', 'unknown']) expect(parseMapMood(v)).toBe('map');
    for (const v of ['legacy', 'off', '0']) expect(parseMapMood(v)).toBe('legacy');
  });

  it('keeps approved neutral and near-neutral maps bit-for-bit identical to legacy', () => {
    const unchangedMaps: readonly [string, string, MapMoodLighting][] = [
      ['XMP27T8', 'temperate', { ambient: 1, red: 1, green: 1, blue: 1 }],
      ['Unrepent', 'temperate', { ambient: 0.9, red: 1, green: 0.95, blue: 0.95 }],
      ['RiverRam', 'temperate', { ambient: 0.95, red: 1, green: 0.9, blue: 0.9 }],
      ['Transylv', 'newurban', { ambient: 0.6, red: 0.9, green: 0.9, blue: 1 }],
      ['XMP01T4', 'temperate', { ambient: 1, red: 1.12, green: 1.12, blue: 1 }],
      ['MoonPatr', 'lunar', { ambient: 0.65, red: 0.85, green: 0.85, blue: 1 }],
    ];
    for (const [, theater, lighting] of unchangedMaps) {
      expect(mapTintWeight(lighting)).toBe(0);
      const mapMode = buildSetup(theater, lighting, 'map');
      const legacyMode = buildSetup(theater, lighting, 'legacy');
      expect(mapMode.settings).toEqual(legacyMode.settings);
      expect(mapMode.alive).toEqual(legacyMode.alive);
    }
  });

  it('preserves cold cyan-blue snow hue, removes sunny clouds/shadows, and lowers snow vehicle gain', () => {
    const xmp32s8: MapMoodLighting = { ambient: 0.8, level: 0.028, red: 0.87, green: 1, blue: 1.1 };
    const legacy = buildSetup('snow', xmp32s8, 'legacy');
    const mood = buildSetup('snow', xmp32s8, 'map');

    // Overcast cold sky: no drifting cloud patches, no directional sprite sun relighting or stretched sun shadows,
    // while keeping HD clarity, sharpness, AO and glass.
    expect(mood.alive.clouds).toBe(false);
    expect(mood.alive.cloud).toBe(0);
    expect(mood.settings.relight).toBe(0);
    expect(mood.settings.shadowFollow).toBe(0);
    expect(mood.settings.shadowLength).toBe(1);
    expect(mood.settings.whiteAdapt).toBe(1);
    expect(mood.settings.mapTintAdapt).toBe(0);
    expect(mood.settings.clarity).toBe(legacy.settings.clarity);
    expect(mood.settings.sharpness).toBe(legacy.settings.sharpness);
    expect(mood.settings.occlusion).toBe(legacy.settings.occlusion);

    // Even with hd-tone=off and hd-alive=1, snow mood suppresses deep cloud blotches.
    const noToneSnow = buildSetup('snow', xmp32s8, 'map', 'cinematic', 'off');
    expect(noToneSnow.alive.clouds).toBe(false);
    expect(noToneSnow.alive.cloud).toBe(0);

    // Original XMP32S8 snow pixel (191, 235, 245): legacy bleached R/B toward 1; map mood keeps the cyan R/B (~0.78).
    const origSnow = [191, 235, 245] as const;
    const linSnow = linear(origSnow);
    const legacySnow = display(
      cinematicGradeRgb(cloudToneRgb(linSnow, 0, legacy.settings.cloudTone!, 0, linSnow, false), legacy.settings),
    );
    const moodSnow = display(
      cinematicGradeRgb(cloudToneRgb(linSnow, 0, mood.settings.cloudTone!, 0, linSnow, false), mood.settings),
    );
    expect(legacySnow[0] / legacySnow[2]).toBeGreaterThan(0.95);
    expect(Math.abs(moodSnow[0] / moodSnow[2] - origSnow[0] / origSnow[2])).toBeLessThan(0.02);

    // Cyan snow (HSV hue ~191 deg) stays on the snow path and never triggers temperate green-grass hue shifts.
    expect(mood.settings.cloudTone!.snow).toBe(1);
    expect(mood.settings.cloudTone!.snowWhite).toBe(0);

    // Object luma on snow drops from legacy's +14 % snowLift boost back to the temperate ~0.95 linear range.
    const vehicleSample = linear([126, 126, 126]);
    const legacyVeh = display(
      cinematicGradeRgb(
        cloudToneRgb(vehicleSample, 0, legacy.settings.cloudTone!, 0, vehicleSample, true),
        legacy.settings,
      ),
    );
    const moodVeh = display(
      cinematicGradeRgb(
        cloudToneRgb(vehicleSample, 0, mood.settings.cloudTone!, 0, vehicleSample, true),
        mood.settings,
      ),
    );
    expect(luma(moodVeh)).toBeLessThan(luma(legacyVeh) * 0.9);
    expect(Math.abs(luma(moodVeh) - 126) / 126).toBeLessThan(0.04);
  });

  it('preserves warm dusk tint on XDeath grass instead of rotating unlit grass back toward green', () => {
    const xdeath: MapMoodLighting = { ambient: 0.75, level: 0.003, red: 1.09, green: 0.8, blue: 0.49 };
    expect(mapTintSpan(xdeath)).toBeGreaterThan(0.5);
    expect(mapTintWeight(xdeath)).toBe(1);

    const legacy = buildSetup('temperate', xdeath, 'legacy');
    const mood = buildSetup('temperate', xdeath, 'map');
    expect(mood.settings.mapTintAdapt).toBe(0);
    expect(mapMoodLush2('temperate', xdeath, 'map').values.grassHue).toBe(0);

    // CloudToneMap evaluates gains on the unlit terrain composite (green grass) and multiplies the map-lit orange pixel.
    const unlitGrassMean = linear([137, 145, 59]);
    const litDuskGrass = linear([119, 89, 22]);
    const legacyGrass = display(
      cinematicGradeRgb(
        cloudToneRgb(litDuskGrass, 0.25, legacy.settings.cloudTone!, 0, unlitGrassMean, false),
        legacy.settings,
      ),
    );
    const moodGrass = display(
      cinematicGradeRgb(
        cloudToneRgb(litDuskGrass, 0.25, mood.settings.cloudTone!, 0, unlitGrassMean, false),
        mood.settings,
      ),
    );
    expect(legacyGrass[0] / legacyGrass[1]).toBeLessThan(1.08);
    expect(moodGrass[0] / moodGrass[1]).toBeGreaterThan(1.32);
    expect(moodGrass[2]).toBeGreaterThan(legacyGrass[2]);
  });

  it('never alters the faithful preset', () => {
    const xmp32s8: MapMoodLighting = { ambient: 0.8, level: 0.028, red: 0.87, green: 1, blue: 1.1 };
    const faithfulMood = buildSetup('snow', xmp32s8, 'map', 'faithful', 'off');
    const faithfulLegacy = buildSetup('snow', xmp32s8, 'legacy', 'faithful', 'off');
    expect(faithfulMood.settings).toEqual(faithfulLegacy.settings);
  });
});

describe('snow display knee (polish5)', () => {
  const snowLight: MapMoodLighting = { ambient: 0.8, red: 0.87, green: 1, blue: 1.1 };
  it('raises the faithful knee on snow and clears it again for legacy or other theatres', () => {
    const snow = buildSetup('snow', snowLight, 'map').settings;
    expect(snow.faithfulKnee).toBe(SNOW_FAITHFUL_KNEE);
    const legacy = buildSetup('snow', snowLight, 'legacy').settings;
    expect(legacy.faithfulKnee).toBeUndefined();
    expect(buildSetup('temperate', { red: 1, green: 1, blue: 1 }, 'map').settings.faithfulKnee).toBeUndefined();
    // A mood switch re-applies onto settings that still carry the knee.
    const reused: HdSettings = { ...snow };
    applyMapMood(reused, {
      theater: 'snow',
      lighting: snowLight,
      mode: 'legacy',
      enhancedLook: true,
      toneStyle: 'lush2',
    });
    expect(reused.faithfulKnee).toBeUndefined();
  });
  it('keeps the original open-snow colour up to the knee and never brightens', () => {
    // Original XMP32S8 open snow (live pair mean) and a bright drift crest.
    for (const srgb of [
      [194, 238, 253],
      [222, 250, 255],
    ] as const) {
      const lin = linear(srgb);
      const old = display(faithfulToneMapRgb(lin));
      const now = display(faithfulToneMapRgb(lin, SNOW_FAITHFUL_KNEE));
      for (let c = 0; c < 3; c++) {
        expect(now[c]).toBeLessThanOrEqual(srgb[c] + 1e-6);
        expect(now[c]).toBeGreaterThan(old[c]);
      }
      expect(luma(now)).toBeGreaterThan(luma(srgb) - 4);
    }
    expect(faithfulCurve(0.9, SNOW_FAITHFUL_KNEE)).toBe(0.9);
    expect(faithfulCurve(1.5, SNOW_FAITHFUL_KNEE)).toBeLessThan(1);
  });
});
