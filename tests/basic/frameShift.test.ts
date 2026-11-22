import { describe, expect, it } from 'vitest';
import {
  FrameShifter,
  frameShiftBounds,
  shiftFrameMarkMatches,
  shiftFrameRegions,
  type FrameShiftRegion,
} from '../../src/graphics/frameShift';
import type { FrameMarkSet } from '../../src/graphics/frameMarks';

const KEY = 0xf81f;
const W = 40,
  H = 30;
const clip = { x: 0, y: 0, width: W, height: H };

function picture(): Uint16Array {
  return new Uint16Array(W * H).fill(KEY);
}
const at = (x: number, y: number) => y * W + x;
const region = (anchorX: number, anchorY: number, dx: number, dy: number): FrameShiftRegion => ({
  anchorX,
  anchorY,
  left: -6,
  top: -6,
  right: 6,
  bottom: 6,
  dx,
  dy,
});

describe('shiftFrameRegions', () => {
  it('keeps a fractional overhead border in front of an overlapping rear annotation footprint', () => {
    const width = 140,
      height = 120;
    const pixels = new Uint16Array(width * height).fill(KEY);
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 36; x++)
        pixels[(46 + y) * width + 47 + x] = y === 0 || y === 3 || x === 0 || x === 35 ? 0xffff : 0x02c0;
    pixels[40 * width + 90] = 0xfa69;
    const sites = [
      { x: -17, y: -29, width: 36, height: 4 },
      { x: 6, y: -2, width: 8, height: 13 },
      { x: -17, y: -25, width: 11, height: 13 },
    ];
    const rear: FrameShiftRegion = {
      anchorX: 97.9296875,
      anchorY: 61.46484375,
      left: -36,
      right: 36,
      top: -46,
      bottom: 26,
      dx: -3,
      dy: -1,
      sites,
      paintOrder: [2, 141],
    };
    const front: FrameShiftRegion = {
      ...rear,
      anchorX: 63.359375,
      anchorY: 74.1796875,
      dx: -5,
      paintOrder: [2, 144],
    };
    const clip = { x: 0, y: 0, width, height };
    const moved = shiftFrameRegions(pixels, width, height, clip, [rear, front], KEY)!;
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 36; x++) expect(moved[(45 + y) * width + 42 + x]).toBe(pixels[(46 + y) * width + 47 + x]);
    expect(moved[39 * width + 87]).toBe(0xfa69);
    const old = shiftFrameRegions(
      pixels,
      width,
      height,
      clip,
      [
        { ...rear, paintOrder: undefined },
        { ...front, paintOrder: undefined },
      ],
      KEY,
    )!;
    expect(old[46 * width + 77]).not.toBe(0xffff);
  });

  it('composites moved annotations in the supplied source painter order, not object registration order', () => {
    const pixels = picture();
    pixels[at(10, 10)] = 1;
    pixels[at(30, 10)] = 2;
    const front = { ...region(30, 10, -10, 0), paintOrder: [2, 2] as const };
    const back = { ...region(10, 10, 10, 0), paintOrder: [2, 1] as const };
    const moved = shiftFrameRegions(pixels, W, H, clip, [front, back], KEY)!;
    expect(moved[at(20, 10)]).toBe(2);
  });

  it('keeps a stationary foreground annotation above a moved background annotation', () => {
    const pixels = picture();
    pixels[at(10, 10)] = 1;
    pixels[at(20, 10)] = 2;
    const front = { ...region(20, 10, 0, 0), paintOrder: [2, 2] as const };
    const back = { ...region(10, 10, 10, 0), paintOrder: [2, 1] as const };
    const moved = shiftFrameRegions(pixels, W, H, clip, [front, back], KEY)!;
    expect(moved[at(20, 10)]).toBe(2);
  });

  it('keeps the opaque group badge below a health bar together beside a nearby anchor', () => {
    const width = 120,
      height = 100;
    const pixels = new Uint16Array(width * height).fill(KEY);
    for (let y = 0; y < 13; y++)
      for (let x = 0; x < 11; x++)
        pixels[(29 + y) * width + 43 + x] = x === 0 || x === 10 || y === 0 || y === 12 || x === 6 ? 0xf800 : 0;
    const sites = [
      { x: -17, y: -29, width: 36, height: 4 },
      { x: 6, y: -2, width: 8, height: 13 },
    ];
    const mobile: FrameShiftRegion = {
      anchorX: 60,
      anchorY: 54,
      left: -36,
      right: 36,
      top: -46,
      bottom: 26,
      dx: 4,
      dy: -5,
      sites: [...sites, { x: -17, y: -25, width: 11, height: 13 }],
    };
    const neighbour: FrameShiftRegion = { ...mobile, anchorX: 42, anchorY: 42, dx: 0, dy: 0, sites: undefined };
    const clip = { x: 0, y: 0, width, height };
    const moved = shiftFrameRegions(pixels, width, height, clip, [mobile, neighbour], KEY)!;
    for (let y = 0; y < 13; y++)
      for (let x = 0; x < 11; x++) expect(moved[(24 + y) * width + 47 + x]).toBe(pixels[(29 + y) * width + 43 + x]);
    const old = shiftFrameRegions(pixels, width, height, clip, [{ ...mobile, sites }, neighbour], KEY)!;
    expect(old[36 * width + 47]).not.toBe(pixels[41 * width + 43]);
  });

  it('keeps a complete overhead border with its object instead of splitting it onto a neighbouring body', () => {
    const width = 120,
      height = 100;
    const pixels = new Uint16Array(width * height).fill(KEY);
    const border = (x: number, y: number) => {
      for (let row = 0; row < 4; row++)
        for (let col = 0; col < 36; col++)
          if (row === 0 || row === 3 || col === 0 || col === 35) pixels[(y + row) * width + x + col] = 0xffff;
    };
    border(43, 25);
    pixels[35 * width + 69] = 0xfea0; // The neighbour's foot mark.
    const mobile = (y: number, dx: number, dy: number): FrameShiftRegion => ({
      anchorX: 60,
      anchorY: y,
      left: -36,
      right: 36,
      top: -46,
      bottom: 26,
      dx,
      dy,
      sites: [
        { x: -17, y: -29, width: 36, height: 4 },
        { x: 6, y: -2, width: 8, height: 13 },
      ],
    });
    const regions = [mobile(54, 4, -5), mobile(31, 0, 0)];
    const moved = shiftFrameRegions(pixels, width, height, { x: 0, y: 0, width, height }, regions, KEY)!;
    for (let row = 0; row < 4; row++)
      for (let col = 0; col < 36; col++)
        if (row === 0 || row === 3 || col === 0 || col === 35)
          expect(moved[(20 + row) * width + 47 + col]).toBe(0xffff);
    expect([...moved].filter((p) => p === 0xffff)).toHaveLength(76);
    expect(moved[35 * width + 69]).toBe(0xfea0);
    expect(pixels[25 * width + 43]).toBe(0xffff);
    // The old body-only Voronoi assignment really does split this border.
    const old = shiftFrameRegions(
      pixels,
      width,
      height,
      { x: 0, y: 0, width, height },
      regions.map(({ sites: _sites, ...region }) => region),
      KEY,
    )!;
    expect(old[20 * width + 47]).toBe(KEY);
  });

  it('moves the marks of a region by its whole-pixel displacement and leaves the rest of the picture', () => {
    const pixels = picture();
    pixels[at(10, 10)] = 1; // mark of the moving object
    pixels[at(11, 8)] = 2;
    pixels[at(30, 20)] = 3; // outside every box (screen text, another overlay)
    const out = shiftFrameRegions(pixels, W, H, clip, [region(10, 10, 3.4, -1.6)], KEY)!;
    expect(out[at(13, 8)]).toBe(1);
    expect(out[at(14, 6)]).toBe(2);
    expect(out[at(10, 10)]).toBe(KEY);
    expect(out[at(11, 8)]).toBe(KEY);
    expect(out[at(30, 20)]).toBe(3);
    // The source picture is untouched.
    expect(pixels[at(10, 10)]).toBe(1);
  });

  it('returns null when nothing moves, so the caller keeps the picture object', () => {
    const pixels = picture();
    pixels[at(10, 10)] = 1;
    expect(shiftFrameRegions(pixels, W, H, clip, [region(10, 10, 0.3, -0.4)], KEY)).toBeNull();
    expect(shiftFrameRegions(pixels, W, H, clip, [], KEY)).toBeNull();
  });

  it('gives a pixel of overlapping boxes to the nearest anchor, so a still neighbour keeps its marks', () => {
    const pixels = picture();
    pixels[at(14, 10)] = 1; // nearer the moving anchor (12, 10)
    pixels[at(17, 10)] = 2; // nearer the still anchor (19, 10)
    const out = shiftFrameRegions(pixels, W, H, clip, [region(12, 10, 0, 4), region(19, 10, 0, 0)], KEY)!;
    expect(out[at(14, 14)]).toBe(1);
    expect(out[at(14, 10)]).toBe(KEY);
    expect(out[at(17, 10)]).toBe(2);
    expect(out[at(17, 14)]).toBe(KEY);
  });

  it('keeps moved pixels inside the clip', () => {
    const pixels = picture();
    pixels[at(2, 2)] = 5;
    const out = shiftFrameRegions(pixels, W, H, { x: 0, y: 0, width: 20, height: 20 }, [region(2, 2, -4, 0)], KEY)!;
    expect(out[at(2, 2)]).toBe(KEY);
    expect([...out].filter((v) => v === 5)).toHaveLength(0);
  });

  it('moves matched mark art with the region owning its centre', () => {
    const set = { templates: [{ width: 4, height: 2 }] } as unknown as FrameMarkSet;
    const matches = [
      { template: 0, x: 8, y: 9 },
      { template: 0, x: 30, y: 20 },
    ];
    const moved = shiftFrameMarkMatches(matches, set, W, H, clip, [region(10, 10, 2, -3)]);
    expect(moved[0]).toEqual({ template: 0, x: 10, y: 6 });
    expect(moved[1]).toBe(matches[1]);
  });

  it('reuses its copy across shifts of one picture and matches a fresh shift every time', () => {
    const pixels = picture();
    pixels[at(10, 10)] = 1;
    pixels[at(12, 9)] = 2;
    pixels[at(30, 20)] = 3;
    const shifter = new FrameShifter();
    const source = {};
    for (const [dx, dy] of [
      [3, -1],
      [-2, 4],
      [0, 0],
      [5, 5],
    ] as const) {
      const regions = [region(10, 10, dx, dy), region(30, 20, 0, 0)];
      const result = shifter.apply(source, pixels, W, H, clip, regions, KEY);
      const fresh = shiftFrameRegions(pixels, W, H, clip, regions, KEY);
      if (!fresh) {
        expect(result).toBeNull();
        continue;
      }
      expect([...result!.pixels]).toEqual([...fresh]);
      expect(result!.dirty).toEqual(frameShiftBounds(regions, W, H, clip));
    }
  });
});

describe('FrameShifter with its box grid', () => {
  it('moves exactly the pixels the plain search over every box moves (random battles of overlapping regions)', async () => {
    const { FrameShifter: Reference } = await import('./fixtures/frameShiftReference');
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    for (let round = 0; round < 20; round++) {
      const width = 220,
        height = 160;
      const pixels = new Uint16Array(width * height);
      for (let i = 0; i < pixels.length; i++) pixels[i] = rand() < 0.6 ? KEY : 1 + Math.floor(rand() * 500);
      const regions: FrameShiftRegion[] = Array.from({ length: 5 + Math.floor(rand() * 120) }, () => ({
        anchorX: rand() * width,
        anchorY: rand() * height,
        left: -10 - rand() * 20,
        top: -20 - rand() * 20,
        right: 10 + rand() * 20,
        bottom: 5 + rand() * 10,
        dx: (rand() - 0.5) * 8,
        dy: (rand() - 0.5) * 8,
        ...(rand() < 0.5 ? { sites: [{ x: rand() * 6 - 3, y: -rand() * 20, width: rand() * 12, height: 2 }] } : {}),
        ...(rand() < 0.5 ? { paintOrder: [Math.floor(rand() * 3), Math.floor(rand() * 50)] as const } : {}),
      }));
      const clip = { x: 3, y: 2, width: width - 10, height: height - 6 };
      const ours = new FrameShifter().apply(pixels, pixels, width, height, clip, regions, KEY);
      const theirs = new Reference().apply(pixels, pixels, width, height, clip, regions, KEY);
      expect(ours?.dirty).toEqual(theirs?.dirty);
      expect(ours && Array.from(ours.pixels)).toEqual(theirs && Array.from(theirs.pixels));
    }
  });
});

describe('FrameShifter memo', () => {
  it('returns the last result for the same picture, regions and clip, and works again for new regions', () => {
    const width = 20,
      height = 10;
    const pixels = new Uint16Array(width * height).fill(KEY);
    pixels[5 * width + 5] = 7;
    const regions: FrameShiftRegion[] = [{ anchorX: 5, anchorY: 5, left: -3, top: -3, right: 3, bottom: 3, dx: 2, dy: 0 }];
    const clip = { x: 0, y: 0, width, height };
    const shifter = new FrameShifter();
    const first = shifter.apply(pixels, pixels, width, height, clip, regions, KEY)!;
    expect(shifter.apply(pixels, pixels, width, height, { ...clip }, regions, KEY)).toBe(first);
    expect(first.pixels[5 * width + 7]).toBe(7);
    const moved = shifter.apply(pixels, pixels, width, height, clip, [{ ...regions[0]!, dx: 1 }], KEY)!;
    expect(moved.pixels[5 * width + 6]).toBe(7);
    expect(moved.pixels[5 * width + 7]).toBe(KEY);
  });
});
