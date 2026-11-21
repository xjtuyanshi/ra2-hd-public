import { describe, expect, it } from 'vitest';
import { LOOK_PRESETS, vehiclePageMatch, type HdSettings } from '../src/HdRenderer';
import { cinematicGradeRgb } from '../src/post';
import {
  PAGE_DAY_GAIN_MAX,
  PAGE_HEADROOM,
  PAGE_HEADROOM_KNEE,
  highlightUntintGains,
  pageDisplayGain,
  pageHighlightRgb,
  untintHighlightRgb,
  withinDisplayRgb,
} from '../src/ra2/vehiclePageDisplay';

const luma = (c: readonly number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
const eotf = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const grey = (display: number): [number, number, number] => [eotf(display), eotf(display), eotf(display)];
const cinematic = LOOK_PRESETS.cinematic.settings as HdSettings;

describe('baked vehicle page display match', () => {
  it('cancels the daylight fill deficit only: capped, never below 1, nothing at night', () => {
    // The cinematic look at 16:30 (fill x exposure measured in the live view).
    const shown: [number, number, number] = [0.945, 0.919, 0.903];
    expect(pageDisplayGain(shown, 0) * luma(shown)).toBeCloseTo(1, 12);
    expect(pageDisplayGain([1, 1, 1], 0)).toBe(1);
    expect(pageDisplayGain([1.2, 1.2, 1.2], 0)).toBe(1);
    expect(pageDisplayGain([0.3, 0.3, 0.3], 0)).toBe(PAGE_DAY_GAIN_MAX);
    expect(pageDisplayGain(shown, 1)).toBe(1);
    const half = pageDisplayGain(shown, 0.5);
    expect(half).toBeGreaterThan(1);
    expect(half).toBeLessThan(pageDisplayGain(shown, 0));
  });

  it('gives headroom to near-white texels only, hue kept', () => {
    // Below the knee (mid-tones, and every texel of a dark map, whose level scale brings white under it): unchanged.
    for (const display of [0.1, 0.5, PAGE_HEADROOM_KNEE[0]])
      expect(pageHighlightRgb(grey(display))).toEqual(grey(display));
    expect(pageHighlightRgb([1, 1, 1])).toEqual([1 + PAGE_HEADROOM, 1 + PAGE_HEADROOM, 1 + PAGE_HEADROOM]);
    const mid = pageHighlightRgb(grey(0.91))[0]! / grey(0.91)[0]!;
    expect(mid).toBeGreaterThan(1);
    expect(mid).toBeLessThan(1 + PAGE_HEADROOM);
    const paint = pageHighlightRgb([0.9, 0.8, 0.7]);
    expect(paint[0] / paint[1]).toBeCloseTo(0.9 / 0.8, 12);
    expect(paint[1] / paint[2]).toBeCloseTo(0.8 / 0.7, 12);
    // White under the full lush2 object cloud shade (display factor 0.8) still reaches display white.
    expect(luma(pageHighlightRgb([1, 1, 1])) * eotf(0.8)).toBeGreaterThan(0.9);
    expect(pageHighlightRgb([1, 1, 1], 0)).toEqual([1, 1, 1]);
  });

  it("divides the grade's highlight tint out so graded highlights come back neutral", () => {
    const tint = cinematic.gradeHighlightTint;
    const gains = highlightUntintGains(tint, 0, 1);
    // Normalised like the grade: grey keeps its luminance.
    expect(luma(gains)).toBeCloseTo(1, 12);
    expect(gains[0]).toBeGreaterThan(1);
    expect(gains[2]).toBeLessThan(1);
    expect(highlightUntintGains(tint, 1, 1)).toEqual([1, 1, 1]);
    expect(highlightUntintGains(tint, 0, 0)).toEqual([1, 1, 1]);
    expect(highlightUntintGains([1, 1, 1], 0, 1)).toEqual([1, 1, 1]);
    const onlyTint = { ...cinematic, gradeBalance: [1, 1, 1], gradeContrast: 0, gradePivotLift: 0, gradeSaturation: 1 };
    onlyTint.gradeShadowTint = [1, 1, 1];
    const exposure: [number, number, number] = [1.3, 1.4, 1.5];
    for (const display of [0.5, 0.8, 0.9]) {
      const shown = grey(display);
      const scene = shown.map((v, i) => v / exposure[i]!) as [number, number, number];
      const plain = cinematicGradeRgb(shown, onlyTint as never);
      const cleared = untintHighlightRgb(scene, exposure, gains).map((v, i) => v * exposure[i]!) as [
        number,
        number,
        number,
      ];
      const graded = cinematicGradeRgb(cleared, onlyTint as never);
      // Without the correction the grade warms the grey; with it red and blue stay together, luminance kept.
      expect(plain[0] - plain[2]).toBeGreaterThan(0.02 * shown[0]);
      expect(Math.abs(graded[0] - graded[2])).toBeLessThan(0.004);
      expect(luma(graded)).toBeCloseTo(luma(shown), 3);
    }
    // No gains: the colour is returned as it was.
    expect(untintHighlightRgb([0.2, 0.3, 0.4], exposure, [1, 1, 1])).toEqual([0.2, 0.3, 0.4]);
  });

  it('keeps a matched page at or below display white with its hue', () => {
    expect(withinDisplayRgb([0.2, 0.3, 0.4], [1.3, 1.4, 1.5])).toEqual([0.2, 0.3, 0.4]);
    const out = withinDisplayRgb([1.2, 0.9, 0.6], [1, 1, 1]);
    expect(Math.max(...out)).toBeCloseTo(1, 12);
    expect(out[1] / out[0]).toBeCloseTo(0.75, 12);
  });

  it('is on by default in an enhanced look and off for legacy, the faithful branch and debug views', () => {
    const frame = {
      fill: [0.732, 0.647, 0.603] as const,
      exposure: [1.2915, 1.4208, 1.4986] as const,
      night: 0.0666,
      gradeWeight: 0.9334,
    };
    const settings = { ...cinematic, vehiclePageDisplay: 'matched' as const, debugView: 'none' as const };
    const on = vehiclePageMatch(settings, true, frame);
    expect(on.match).toBe(1);
    expect(on.gain).toBeGreaterThan(1.05);
    expect(on.gain).toBeLessThan(1.1);
    expect(on.untint[0]).toBeGreaterThan(1.1);
    expect(on.untint[2]).toBeLessThan(0.87);
    const off = { match: 0, gain: 1, untint: [1, 1, 1] };
    expect(vehiclePageMatch({ ...settings, vehiclePageDisplay: 'legacy' }, true, frame)).toEqual(off);
    expect(vehiclePageMatch(settings, false, frame)).toEqual(off);
    expect(vehiclePageMatch({ ...settings, debugView: 'voxel-xy' as never }, true, frame)).toEqual(off);
    // Without a display grade there is no tint to divide out.
    expect(vehiclePageMatch(settings, true, { ...frame, gradeWeight: 0 }).untint).toEqual([1, 1, 1]);
  });
});
