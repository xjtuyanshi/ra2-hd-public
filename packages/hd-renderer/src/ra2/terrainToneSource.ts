import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three/webgpu';
import type { Steps } from '../timeSlice';

/**
 * The deep mip levels of a whole-map terrain image, made on the CPU from its decoded PNG the way the GPU makes them for
 * the PNG texture (an rgba8unorm-srgb texture's mipmap pass: each level a linear-filtered sample of the one above at
 * its texel centres, colour averaged in linear light, stored as 8-bit sRGB).
 *
 * Why: the cloud-tone means (cloudToneMeanNode) sample levels ~5.3 and ~7.6 of the terrain image and classify the
 * mean (grass/sand thresholds) with a steep gain. When the terrain is drawn from a block-compressed copy
 * (terrainMapCompressed), those levels came from the ASTC chain (mean error 1.6–2 levels, p99 13–15 at levels 5 and 7
 * on XMP27T8) and the classification moved the tone by up to ±18 levels in bands along sand/grass edges and shores.
 * Level `level` of the PNG chain (a small texture; the GPU makes its own mips below it, as it did for the PNG) gives
 * the tone map the means of the uncompressed build.
 */
export const TERRAIN_TONE_SOURCE_LEVEL = 4;

const SRGB_TO_LINEAR = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    table[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  return table;
})();

/**
 * Linear light to an sRGB byte through a table (the per-texel power was 0.86 s of the 1.5 s this pass took on
 * XMP27T8, mem5 round 2): 64 Ki steps over [0, 1]; near black, where the curve is steepest (12.92), one step is
 * 0.05 of a byte, so the table and the exact curve round to the same byte except at exact rounding ties.
 */
const LINEAR_STEPS = 65535;
const LINEAR_TO_SRGB = (() => {
  const table = new Uint8Array(LINEAR_STEPS + 1);
  for (let i = 0; i <= LINEAR_STEPS; i++) {
    const v = i / LINEAR_STEPS;
    table[i] = Math.round((v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) * 255);
  }
  return table;
})();
function linearToSrgbByte(v: number): number {
  return LINEAR_TO_SRGB[v <= 0 ? 0 : v >= 1 ? LINEAR_STEPS : Math.round(v * LINEAR_STEPS)]!;
}

interface Level {
  data: Uint8Array;
  width: number;
  height: number;
}

/** One mip step: dst texel (x, y) = bilinear sample of src at its texel centre, in linear light (alpha as stored). */
export function* halveSteps(src: Uint8Array, sw: number, sh: number): Steps<Level> {
  const dw = Math.max(1, sw >> 1),
    dh = Math.max(1, sh >> 1);
  const out = new Uint8Array(dw * dh * 4);
  if (sw === dw * 2 && sh === dh * 2) {
    // Even sizes: the texel centre falls between four texels with equal weights (the general path's result exactly).
    for (let y = 0; y < dh; y++, yield) {
      let i0 = y * 2 * sw * 4;
      let i1 = i0 + sw * 4;
      let o = y * dw * 4;
      for (let x = 0; x < dw; x++, i0 += 8, i1 += 8, o += 4) {
        for (let c = 0; c < 3; c++)
          out[o + c] = linearToSrgbByte(
            (SRGB_TO_LINEAR[src[i0 + c]!]! +
              SRGB_TO_LINEAR[src[i0 + 4 + c]!]! +
              SRGB_TO_LINEAR[src[i1 + c]!]! +
              SRGB_TO_LINEAR[src[i1 + 4 + c]!]!) *
              0.25,
          );
        out[o + 3] = Math.round((src[i0 + 3]! + src[i0 + 7]! + src[i1 + 3]! + src[i1 + 7]!) * 0.25);
      }
    }
    return { data: out, width: dw, height: dh };
  }
  const fx = sw / dw,
    fy = sh / dh;
  for (let y = 0; y < dh; y++, yield) {
    const sy = (y + 0.5) * fy - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < dw; x++) {
      const sx = (x + 0.5) * fx - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, sx - x0));
      const i00 = (y0 * sw + x0) * 4,
        i10 = (y0 * sw + x1) * 4,
        i01 = (y1 * sw + x0) * 4,
        i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - wx) * (1 - wy),
        w10 = wx * (1 - wy),
        w01 = (1 - wx) * wy,
        w11 = wx * wy;
      const o = (y * dw + x) * 4;
      for (let c = 0; c < 3; c++)
        out[o + c] = linearToSrgbByte(
          SRGB_TO_LINEAR[src[i00 + c]!]! * w00 +
            SRGB_TO_LINEAR[src[i10 + c]!]! * w10 +
            SRGB_TO_LINEAR[src[i01 + c]!]! * w01 +
            SRGB_TO_LINEAR[src[i11 + c]!]! * w11,
        );
      out[o + 3] = Math.round(src[i00 + 3]! * w00 + src[i10 + 3]! * w10 + src[i01 + 3]! * w01 + src[i11 + 3]! * w11);
    }
  }
  return { data: out, width: dw, height: dh };
}

/** Level `level` of the PNG's mip chain (rows top-down like the composite). */
export function* terrainToneLevelSteps(
  pixels: Uint8Array,
  width: number,
  height: number,
  level = TERRAIN_TONE_SOURCE_LEVEL,
): Steps<Level> {
  let current: Level = { data: pixels, width, height };
  for (let l = 0; l < level && (current.width > 1 || current.height > 1); l++)
    current = yield* halveSteps(current.data, current.width, current.height);
  return current;
}

/** A mipmapped sRGB texture of one tone-source level (see terrainToneLevelSteps). */
export function terrainToneSourceTexture(level: Level): DataTexture {
  const texture = new DataTexture(level.data, level.width, level.height, RGBAFormat, UnsignedByteType);
  texture.colorSpace = SRGBColorSpace;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.name = 'terrainToneSource';
  texture.needsUpdate = true;
  return texture;
}
