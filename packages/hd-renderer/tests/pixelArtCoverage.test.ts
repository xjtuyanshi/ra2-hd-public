import { describe, expect, it } from 'vitest';
import {
  NARROW_SLOPE,
  WIDE_SLOPE,
  hybridCoverage,
  isoAlpha,
  narrowCoverage,
  sharpPhase,
  wideCoverage,
  type MaskAt,
} from '../src/pixelArtCoverage';
import { onSpriteAntialias, parseSpriteAntialias, setSpriteAntialias, spriteAntialias } from '../src/spriteAntialias';

/** Below the line y = slope * x + c (texel centres), as a 1x art mask's lower edge. */
const halfPlane =
  (slope: number, c = 10.3): MaskAt =>
  (x, y) =>
    y + 0.5 > (x + 0.5) * slope + c ? 1 : 0;

/** Peak-to-peak swing (texels) of a field's 0.5 iso-line around the ideal straight edge, over 24 texels of edge. */
function ripple(field: (mask: MaskAt, x: number, y: number) => number, slope: number): number {
  const mask = halfPlane(slope);
  const deviations: number[] = [];
  for (let x = 24; x < 48; x += 0.2) {
    let y = 4;
    while (y < 45 && field(mask, x, y) < 0.5) y += 0.01;
    deviations.push(y - (x * slope + 10.3));
  }
  return Math.max(...deviations) - Math.min(...deviations);
}

const hybrid = (mask: MaskAt, x: number, y: number) =>
  hybridCoverage(narrowCoverage(mask, x, y), wideCoverage(mask, x, y));

/** Width (texels) of the part of a vertical cut at x = 40.3 where the field is at least 0.5. */
function widthAcross(mask: MaskAt, field: (mask: MaskAt, x: number, y: number) => number): number {
  let inside = 0;
  for (let y = 34; y < 46; y += 0.01) if (field(mask, 40.3, y) >= 0.5) inside += 0.01;
  return inside;
}

describe('pixel-art coverage (hd-spriteaa)', () => {
  it('straightens the stair steps of 2:1 and 4:1 edges', () => {
    // Nearest magnification swings by a whole texel; the 3x3 B-spline still by a third / over half of one.
    expect(ripple(narrowCoverage, 0.5)).toBeGreaterThan(0.3);
    expect(ripple(narrowCoverage, 0.25)).toBeGreaterThan(0.55);
    expect(ripple(hybrid, 0.5)).toBeLessThan(0.13);
    expect(ripple(hybrid, 0.25)).toBeLessThan(0.3);
  });

  it('keeps one-texel lines and slits that the wide coverage alone would erase', () => {
    const line: MaskAt = (_x, y) => (y === 40 ? 1 : 0);
    const slit: MaskAt = (_x, y) => (y === 40 ? 0 : 1);
    expect(widthAcross(line, wideCoverage)).toBe(0);
    expect(widthAcross(line, hybrid)).toBeGreaterThan(0.8);
    expect(12 - widthAcross(slit, hybrid)).toBeGreaterThan(0.8);
  });

  it('draws the iso-line with a one-screen-pixel ramp at any magnification', () => {
    for (const pixels of [2.5, 3.72]) {
      // Half a screen pixel either side of the iso-line, in coverage units, along each field's slope.
      for (const slope of [NARROW_SLOPE, WIDE_SLOPE]) {
        const halfPixel = (0.5 * slope) / pixels;
        expect(isoAlpha(0.5, slope, pixels)).toBeCloseTo(0.5, 6);
        expect(isoAlpha(0.5 + halfPixel, slope, pixels)).toBeCloseTo(1, 6);
        expect(isoAlpha(0.5 - halfPixel, slope, pixels)).toBeCloseTo(0, 6);
      }
    }
  });

  it('keeps magnified texels flat inside and blends one screen pixel at their boundary', () => {
    // 2.5 screen pixels per texel: the inner 1.5 pixels are one texel's colour, the boundary pixel blends.
    expect(sharpPhase(0.1, 2.5)).toBe(0);
    expect(sharpPhase(0.29, 2.5)).toBe(0);
    expect(sharpPhase(0.5, 2.5)).toBeCloseTo(0.5, 6);
    expect(sharpPhase(0.71, 2.5)).toBe(1);
    // At or below 1:1 it is plain bilinear.
    expect(sharpPhase(0.25, 0.8)).toBeCloseTo(0.25, 6);
  });
});

describe('hd-spriteaa switch', () => {
  it('parses the page option and notifies the shader uniform', () => {
    expect(parseSpriteAntialias('1')).toBe(1);
    expect(parseSpriteAntialias('on')).toBe(1);
    expect(parseSpriteAntialias(null)).toBe(0);
    expect(parseSpriteAntialias('0')).toBe(0);
    const seen: number[] = [];
    const off = onSpriteAntialias((level) => seen.push(level));
    setSpriteAntialias(1);
    setSpriteAntialias(1);
    setSpriteAntialias(0);
    off();
    setSpriteAntialias(1);
    expect(seen).toEqual([0, 1, 0]);
    expect(spriteAntialias()).toBe(1);
    setSpriteAntialias(0);
  });
});
