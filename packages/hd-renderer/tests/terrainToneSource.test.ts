import { describe, expect, it } from 'vitest';
import { runSteps } from '../src/timeSlice';
import { halveSteps, terrainToneLevelSteps, terrainToneSourceTexture } from '../src/ra2/terrainToneSource';

const toLinear = (b: number) => {
  const c = b / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const toByte = (v: number) => Math.round((v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) * 255);

describe('terrain tone source (the PNG mip chain on the CPU)', () => {
  it('an even step is the 2x2 average in linear light; alpha averages as stored', () => {
    // 2x2 -> 1x1: black, white, a sand tone and a grass tone.
    const src = new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 214, 180, 120, 255, 70, 120, 40, 0]);
    const { data, width, height } = runSteps(halveSteps(src, 2, 2));
    expect([width, height]).toEqual([1, 1]);
    for (let c = 0; c < 3; c++) {
      const want = toByte(
        (toLinear(src[c]!) + toLinear(src[4 + c]!) + toLinear(src[8 + c]!) + toLinear(src[12 + c]!)) / 4,
      );
      expect(data[c]).toBe(want);
    }
    expect(data[3]).toBe(Math.round((255 * 3) / 4));
  });
  it('an odd axis samples the level above at its texel centres (full extent, like the GPU mipmap pass)', () => {
    // 3x1 -> 1x1: the centre texel exactly.
    const src = new Uint8Array([10, 10, 10, 255, 200, 100, 50, 255, 30, 30, 30, 255]);
    const { data, width } = runSteps(halveSteps(src, 3, 1));
    expect(width).toBe(1);
    expect(Array.from(data)).toEqual([200, 100, 50, 255]);
  });
  it('level 4 of a 70x37 image is 4x2 and its texture is mipmapped sRGB', () => {
    const pixels = new Uint8Array(70 * 37 * 4).fill(128);
    const level = runSteps(terrainToneLevelSteps(pixels, 70, 37, 4));
    expect([level.width, level.height]).toEqual([4, 2]);
    expect(Array.from(level.data.slice(0, 4))).toEqual([128, 128, 128, 128]);
    const texture = terrainToneSourceTexture(level);
    expect(texture.generateMipmaps).toBe(true);
    expect(texture.colorSpace).toBe('srgb');
  });
});
