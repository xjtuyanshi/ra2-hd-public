import type { VmFrame } from '../vm86/win32';

export interface PixelRegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExtractedRgbRegion {
  width: number;
  height: number;
  /** Tightly packed RGB888 (width * height * 3). */
  rgb: Uint8Array;
  /** 32-bit FNV-1a hash of the region's source pixels and dimensions. */
  hash: number;
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function validRegion(frame: VmFrame, rect: PixelRegionRect): boolean {
  return (
    Number.isInteger(rect.x) &&
    Number.isInteger(rect.y) &&
    Number.isInteger(rect.width) &&
    Number.isInteger(rect.height) &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.width <= frame.width &&
    rect.y + rect.height <= frame.height
  );
}

/**
 * Compute a fast 32-bit FNV-1a hash of a rectangular region inside `frame`
 * without allocating intermediate buffers, returning null when pixel backing is absent.
 */
export function hashFrameRegion(frame: VmFrame, rect: PixelRegionRect): number | null {
  if (!validRegion(frame, rect)) return null;
  const total = frame.width * frame.height;
  let h = FNV_OFFSET;
  h = Math.imul(h ^ rect.width, FNV_PRIME);
  h = Math.imul(h ^ rect.height, FNV_PRIME);

  if (frame.rgb565 && frame.rgb565.length >= total && !frame.rgba) {
    const src = frame.rgb565;
    for (let row = 0; row < rect.height; row++) {
      let idx = (rect.y + row) * frame.width + rect.x;
      for (let col = 0; col < rect.width; col++, idx++) {
        h = Math.imul(h ^ src[idx]!, FNV_PRIME);
      }
    }
    return h >>> 0;
  }
  if (frame.rgba && frame.rgba.length >= total * 4) {
    const src = frame.rgba;
    for (let row = 0; row < rect.height; row++) {
      let idx = ((rect.y + row) * frame.width + rect.x) * 4;
      for (let col = 0; col < rect.width; col++, idx += 4) {
        const packed = (src[idx]! << 16) | (src[idx + 1]! << 8) | src[idx + 2]!;
        h = Math.imul(h ^ packed, FNV_PRIME);
      }
    }
    return h >>> 0;
  }
  if (frame.pixels.length >= total && frame.palette.length >= 1024) {
    const px = frame.pixels;
    const pal = frame.palette;
    for (let row = 0; row < rect.height; row++) {
      let idx = (rect.y + row) * frame.width + rect.x;
      for (let col = 0; col < rect.width; col++, idx++) {
        const p = px[idx]! * 4;
        const packed = (pal[p]! << 16) | (pal[p + 1]! << 8) | pal[p + 2]!;
        h = Math.imul(h ^ packed, FNV_PRIME);
      }
    }
    return h >>> 0;
  }
  return null;
}

/** Extract RGB888 pixels and their FNV-1a hash from `rect` of `frame`. */
export function extractFrameRgbRegion(frame: VmFrame, rect: PixelRegionRect): ExtractedRgbRegion | null {
  if (!validRegion(frame, rect)) return null;
  const total = frame.width * frame.height;
  const rgb = new Uint8Array(rect.width * rect.height * 3);
  let h = FNV_OFFSET;
  h = Math.imul(h ^ rect.width, FNV_PRIME);
  h = Math.imul(h ^ rect.height, FNV_PRIME);

  if (frame.rgb565 && frame.rgb565.length >= total && !frame.rgba) {
    const src = frame.rgb565;
    let dst = 0;
    for (let row = 0; row < rect.height; row++) {
      let idx = (rect.y + row) * frame.width + rect.x;
      for (let col = 0; col < rect.width; col++, idx++, dst += 3) {
        const v = src[idx]!;
        h = Math.imul(h ^ v, FNV_PRIME);
        const r5 = (v >>> 11) & 31;
        const g6 = (v >>> 5) & 63;
        const b5 = v & 31;
        rgb[dst] = (r5 << 3) | (r5 >>> 2);
        rgb[dst + 1] = (g6 << 2) | (g6 >>> 4);
        rgb[dst + 2] = (b5 << 3) | (b5 >>> 2);
      }
    }
    return { width: rect.width, height: rect.height, rgb, hash: h >>> 0 };
  }
  if (frame.rgba && frame.rgba.length >= total * 4) {
    const src = frame.rgba;
    let dst = 0;
    for (let row = 0; row < rect.height; row++) {
      let idx = ((rect.y + row) * frame.width + rect.x) * 4;
      for (let col = 0; col < rect.width; col++, idx += 4, dst += 3) {
        const r = src[idx]!;
        const g = src[idx + 1]!;
        const b = src[idx + 2]!;
        h = Math.imul(h ^ ((r << 16) | (g << 8) | b), FNV_PRIME);
        rgb[dst] = r;
        rgb[dst + 1] = g;
        rgb[dst + 2] = b;
      }
    }
    return { width: rect.width, height: rect.height, rgb, hash: h >>> 0 };
  }
  if (frame.pixels.length >= total && frame.palette.length >= 1024) {
    const px = frame.pixels;
    const pal = frame.palette;
    let dst = 0;
    for (let row = 0; row < rect.height; row++) {
      let idx = (rect.y + row) * frame.width + rect.x;
      for (let col = 0; col < rect.width; col++, idx++, dst += 3) {
        const p = px[idx]! * 4;
        const r = pal[p]!;
        const g = pal[p + 1]!;
        const b = pal[p + 2]!;
        h = Math.imul(h ^ ((r << 16) | (g << 8) | b), FNV_PRIME);
        rgb[dst] = r;
        rgb[dst + 1] = g;
        rgb[dst + 2] = b;
      }
    }
    return { width: rect.width, height: rect.height, rgb, hash: h >>> 0 };
  }
  return null;
}

function clampIndex(v: number, limit: number): number {
  return v < 0 ? 0 : v >= limit ? limit - 1 : v;
}

function colorDist(rgb: Uint8Array, iA: number, iB: number): number {
  const ar = rgb[iA]! / 255;
  const ag = rgb[iA + 1]! / 255;
  const ab = rgb[iA + 2]! / 255;
  const br = rgb[iB]! / 255;
  const bg = rgb[iB + 1]! / 255;
  const bb = rgb[iB + 2]! / 255;
  const r = 0.5 * (ar + br);
  const dr = ar - br;
  const dg = ag - bg;
  const db = ab - bb;
  return Math.sqrt((2 + r) * dr * dr + 4 * dg * dg + (3 - r) * db * db) / 3;
}

function cornerStrength(d: number, ax: number, ay: number, bx: number, by: number): number {
  if (!(2 * d < ax + ay)) return 0;
  const diff = ax - ay;
  const w1 = Math.max(0.5 - d, 0) / 0.5;
  const orient = Math.min(ax, bx) + ax > Math.min(ay, by) + ay ? diff : -diff;
  const w2 = Math.max(0, Math.min(1, 1 - d + orient));
  return w1 * w2 * ax * ay;
}

function clearCorner(cx: number, cy: number, ax: number, ay: number, bx: number, by: number): boolean {
  return cx >= Math.max(Math.min(ax, ay), Math.min(bx, by)) && cy >= Math.max(Math.min(ax, by), Math.min(bx, ay));
}

const SUBPIX_DX = [0, -1, -2, 1, 2, 0, 0, 0, 0];
const SUBPIX_DY = [0, 0, 0, 0, 0, -1, -2, 1, 2];

/**
 * CPU port of Sp00kyFox's ScaleFX 3x (MIT; see src/ui/pages/game/scalefxUpscale.ts),
 * producing a `width * 3` by `height * 3` RGB888 image from `rgb`.
 */
export function scalefx3xRgb(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  const metric = new Float32Array(n * 4);
  const strength = new Float32Array(n * 4);
  // Bit-packed tags per pixel: bits 0..3 corn, 4..7 hori, 8..11 vert, 12..15 or.
  const tags = new Uint16Array(n);

  const at = (x: number, y: number) => clampIndex(y, height) * width + clampIndex(x, width);

  // Pass 0: perceptual colour-distance metrics (EA, EB, EC, EF).
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const e3 = i * 3;
      const m4 = i * 4;
      metric[m4] = colorDist(rgb, e3, at(x - 1, y - 1) * 3);
      metric[m4 + 1] = colorDist(rgb, e3, at(x, y - 1) * 3);
      metric[m4 + 2] = colorDist(rgb, e3, at(x + 1, y - 1) * 3);
      metric[m4 + 3] = colorDist(rgb, e3, at(x + 1, y) * 3);
    }
  }

  // Pass 1: corner strength.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const A = at(x - 1, y - 1) * 4;
      const B = at(x, y - 1) * 4;
      const D = at(x - 1, y) * 4;
      const E = i * 4;
      const F = at(x + 1, y) * 4;
      const G = at(x - 1, y + 1) * 4;
      const H = at(x, y + 1) * 4;
      const I = at(x + 1, y + 1) * 4;
      strength[E] = cornerStrength(metric[D + 2]!, metric[D + 3]!, metric[E + 1]!, metric[A + 3]!, metric[D + 1]!);
      strength[E + 1] = cornerStrength(metric[F]!, metric[E + 3]!, metric[E + 1]!, metric[B + 3]!, metric[F + 1]!);
      strength[E + 2] = cornerStrength(metric[H + 2]!, metric[E + 3]!, metric[H + 1]!, metric[H + 3]!, metric[I + 1]!);
      strength[E + 3] = cornerStrength(metric[H]!, metric[D + 3]!, metric[H + 1]!, metric[G + 3]!, metric[G + 1]!);
    }
  }

  // Pass 2: junction dominance and directional edge tags.
  const jD = new Float32Array(4);
  const jS = new Float32Array(4);
  const jFlags = (s0: number, d0: number, s1: number, d1: number, s2: number, d2: number, s3: number, d3: number) => {
    jS[0] = s0;
    jS[1] = s1;
    jS[2] = s2;
    jS[3] = s3;
    jD[0] = d0;
    jD[1] = d1;
    jD[2] = d2;
    jD[3] = d3;
    let mask = 0;
    for (let k = 0; k < 4; k++) {
      const dk = jD[k]!;
      if (dk > 0) {
        const next = jD[(k + 1) & 3]!;
        const opp = jD[(k + 2) & 3]!;
        const prev = jD[(k + 3) & 3]!;
        if ((next <= 0 && prev <= 0) || dk + opp > next + prev) mask |= 1 << k;
      }
    }
    return mask;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const mA = at(x - 1, y - 1) * 4;
      const mB = at(x, y - 1) * 4;
      const mD = at(x - 1, y) * 4;
      const mE = i * 4;
      const mF = at(x + 1, y) * 4;
      const mG = at(x - 1, y + 1) * 4;
      const mH = at(x, y + 1) * 4;
      const mI = at(x + 1, y + 1) * 4;

      const sA = mA;
      const sB = mB;
      const sC = at(x + 1, y - 1) * 4;
      const sD = mD;
      const sE = mE;
      const sF = mF;
      const sG = mG;
      const sH = mH;
      const sI = mI;

      const jx = jFlags(
        strength[sA + 2]!,
        2 * strength[sA + 2]! - (strength[sA + 1]! + strength[sA + 3]!),
        strength[sB + 3]!,
        2 * strength[sB + 3]! - (strength[sB + 2]! + strength[sB]!),
        strength[sE]!,
        2 * strength[sE]! - (strength[sE + 3]! + strength[sE + 1]!),
        strength[sD + 1]!,
        2 * strength[sD + 1]! - (strength[sD]! + strength[sD + 2]!),
      );
      const rx0 =
        (jx & 4) !== 0 ||
        ((jx & 2) === 0 && (jx & 8) === 0 && jS[2]! > 0 && ((jx & 1) !== 0 || jS[0]! + jS[2]! > jS[1]! + jS[3]!));

      const jy = jFlags(
        strength[sB + 2]!,
        2 * strength[sB + 2]! - (strength[sB + 1]! + strength[sB + 3]!),
        strength[sC + 3]!,
        2 * strength[sC + 3]! - (strength[sC + 2]! + strength[sC]!),
        strength[sF]!,
        2 * strength[sF]! - (strength[sF + 3]! + strength[sF + 1]!),
        strength[sE + 1]!,
        2 * strength[sE + 1]! - (strength[sE]! + strength[sE + 2]!),
      );
      const ry0 =
        (jy & 8) !== 0 ||
        ((jy & 4) === 0 && (jy & 1) === 0 && jS[3]! > 0 && ((jy & 2) !== 0 || jS[1]! + jS[3]! > jS[0]! + jS[2]!));

      const jz = jFlags(
        strength[sE + 2]!,
        2 * strength[sE + 2]! - (strength[sE + 1]! + strength[sE + 3]!),
        strength[sF + 3]!,
        2 * strength[sF + 3]! - (strength[sF + 2]! + strength[sF]!),
        strength[sI]!,
        2 * strength[sI]! - (strength[sI + 3]! + strength[sI + 1]!),
        strength[sH + 1]!,
        2 * strength[sH + 1]! - (strength[sH]! + strength[sH + 2]!),
      );
      const rz0 =
        (jz & 1) !== 0 ||
        ((jz & 8) === 0 && (jz & 2) === 0 && jS[0]! > 0 && ((jz & 4) !== 0 || jS[0]! + jS[2]! > jS[1]! + jS[3]!));

      const jw = jFlags(
        strength[sD + 2]!,
        2 * strength[sD + 2]! - (strength[sD + 1]! + strength[sD + 3]!),
        strength[sE + 3]!,
        2 * strength[sE + 3]! - (strength[sE + 2]! + strength[sE]!),
        strength[sH]!,
        2 * strength[sH]! - (strength[sH + 3]! + strength[sH + 1]!),
        strength[sG + 1]!,
        2 * strength[sG + 1]! - (strength[sG]! + strength[sG + 2]!),
      );
      const rw0 =
        (jw & 2) !== 0 ||
        ((jw & 1) === 0 && (jw & 4) === 0 && jS[1]! > 0 && ((jw & 8) !== 0 || jS[1]! + jS[3]! > jS[0]! + jS[2]!));

      const rx = rx0 && ((jx & 4) !== 0 || !(rw0 && ry0));
      const ry = ry0 && ((jy & 8) !== 0 || !(rx0 && rz0));
      const rz = rz0 && ((jz & 1) !== 0 || !(ry0 && rw0));
      const rw = rw0 && ((jw & 2) !== 0 || !(rz0 && rx0));

      const clrX = clearCorner(
        metric[mD + 2]!,
        metric[mE]!,
        metric[mD + 3]!,
        metric[mE + 1]!,
        metric[mA + 3]!,
        metric[mD + 1]!,
      );
      const clrY = clearCorner(
        metric[mF]!,
        metric[mE + 2]!,
        metric[mE + 3]!,
        metric[mE + 1]!,
        metric[mB + 3]!,
        metric[mF + 1]!,
      );
      const clrZ = clearCorner(
        metric[mH + 2]!,
        metric[mI]!,
        metric[mE + 3]!,
        metric[mH + 1]!,
        metric[mH + 3]!,
        metric[mI + 1]!,
      );
      const clrW = clearCorner(
        metric[mH]!,
        metric[mG + 2]!,
        metric[mD + 3]!,
        metric[mH + 1]!,
        metric[mG + 3]!,
        metric[mG + 1]!,
      );

      const hx = Math.min(metric[mD + 3]!, metric[mA + 3]!);
      const hy = Math.min(metric[mE + 3]!, metric[mB + 3]!);
      const hz = Math.min(metric[mE + 3]!, metric[mH + 3]!);
      const hw = Math.min(metric[mD + 3]!, metric[mG + 3]!);

      const vx = Math.min(metric[mE + 1]!, metric[mD + 1]!);
      const vy = Math.min(metric[mE + 1]!, metric[mF + 1]!);
      const vz = Math.min(metric[mH + 1]!, metric[mI + 1]!);
      const vw = Math.min(metric[mH + 1]!, metric[mG + 1]!);

      let packed = 0;
      if (rx) packed |= 1;
      if (ry) packed |= 2;
      if (rz) packed |= 4;
      if (rw) packed |= 8;
      if (hx < vx && clrX) packed |= 16;
      if (hy < vy && clrY) packed |= 32;
      if (hz < vz && clrZ) packed |= 64;
      if (hw < vw && clrW) packed |= 128;
      if (hx > vx && clrX) packed |= 256;
      if (hy > vy && clrY) packed |= 512;
      if (hz > vz && clrZ) packed |= 1024;
      if (hw > vw && clrW) packed |= 2048;
      if (hx + metric[mD + 3]! > vx + metric[mE + 1]!) packed |= 4096;
      if (hy + metric[mE + 3]! > vy + metric[mE + 1]!) packed |= 8192;
      if (hz + metric[mE + 3]! > vz + metric[mH + 1]!) packed |= 16384;
      if (hw + metric[mD + 3]! > vw + metric[mH + 1]!) packed |= 32768;
      tags[i] = packed;
    }
  }

  // Pass 3 + Pass 4 fused: subpixel mapping -> 3x RGB output.
  const outWidth = width * 3;
  const out = new Uint8Array(outWidth * height * 3 * 3);
  const c = (t: number, k: number) => ((t >>> k) & 1) !== 0;
  const h = (t: number, k: number) => ((t >>> (4 + k)) & 1) !== 0;
  const v = (t: number, k: number) => ((t >>> (8 + k)) & 1) !== 0;
  const o = (t: number, k: number) => ((t >>> (12 + k)) & 1) !== 0;

  const writeSub = (ox: number, oy: number, sx: number, sy: number, sel: number) => {
    const p = at(sx + SUBPIX_DX[sel]!, sy + SUBPIX_DY[sel]!) * 3;
    const d = (oy * outWidth + ox) * 3;
    out[d] = rgb[p]!;
    out[d + 1] = rgb[p + 1]!;
    out[d + 2] = rgb[p + 2]!;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const E = tags[y * width + x]!;
      const D = tags[at(x - 1, y)]!;
      const D0 = tags[at(x - 2, y)]!;
      const D1 = tags[at(x - 3, y)]!;
      const F = tags[at(x + 1, y)]!;
      const F0 = tags[at(x + 2, y)]!;
      const F1 = tags[at(x + 3, y)]!;
      const B = tags[at(x, y - 1)]!;
      const B0 = tags[at(x, y - 2)]!;
      const B1 = tags[at(x, y - 3)]!;
      const H = tags[at(x, y + 1)]!;
      const H0 = tags[at(x, y + 2)]!;
      const H1 = tags[at(x, y + 3)]!;

      const lvl1x = c(E, 0) && (c(D, 2) || c(B, 2));
      const lvl1y = c(E, 1) && (c(F, 3) || c(B, 3));
      const lvl1z = c(E, 2) && (c(F, 0) || c(H, 0));
      const lvl1w = c(E, 3) && (c(D, 1) || c(H, 1));

      const lvl2x0 = c(E, 0) && h(E, 1) && c(D, 2);
      const lvl2x1 = c(E, 1) && h(E, 0) && c(F, 3);
      const lvl2y0 = c(E, 1) && v(E, 2) && c(B, 3);
      const lvl2y1 = c(E, 2) && v(E, 1) && c(H, 0);
      const lvl2z0 = c(E, 3) && h(E, 2) && c(D, 1);
      const lvl2z1 = c(E, 2) && h(E, 3) && c(F, 0);
      const lvl2w0 = c(E, 0) && v(E, 3) && c(B, 2);
      const lvl2w1 = c(E, 3) && v(E, 0) && c(H, 1);

      const lvl3x0 = lvl2x1 && h(D, 1) && h(D, 0) && h(F, 2);
      const lvl3x1 = lvl2w1 && v(B, 3) && v(B, 0) && v(H, 2);
      const lvl3y0 = lvl2x0 && h(F, 0) && h(F, 1) && h(D, 3);
      const lvl3y1 = lvl2y1 && v(B, 2) && v(B, 1) && v(H, 3);
      const lvl3z0 = lvl2z0 && h(F, 3) && h(F, 2) && h(D, 0);
      const lvl3z1 = lvl2y0 && v(H, 1) && v(H, 2) && v(B, 0);
      const lvl3w0 = lvl2z1 && h(D, 2) && h(D, 3) && h(F, 1);
      const lvl3w1 = lvl2w0 && v(H, 0) && v(H, 3) && v(B, 1);

      const lvl4x0 = c(D, 0) && h(D, 1) && h(E, 0) && h(E, 1) && h(F, 0) && h(F, 1) && c(D0, 2) && h(D0, 3);
      const lvl4x1 = c(B, 0) && v(B, 3) && v(E, 0) && v(E, 3) && v(H, 0) && v(H, 3) && c(B0, 2) && v(B0, 1);
      const lvl4y0 = c(F, 1) && h(F, 0) && h(E, 1) && h(E, 0) && h(D, 1) && h(D, 0) && c(F0, 3) && h(F0, 2);
      const lvl4y1 = c(B, 1) && v(B, 2) && v(E, 1) && v(E, 2) && v(H, 1) && v(H, 2) && c(B0, 3) && v(B0, 0);
      const lvl4z0 = c(F, 2) && h(F, 3) && h(E, 2) && h(E, 3) && h(D, 2) && h(D, 3) && c(F0, 0) && h(F0, 1);
      const lvl4z1 = c(H, 2) && v(H, 1) && v(E, 2) && v(E, 1) && v(B, 2) && v(B, 1) && c(H0, 0) && v(H0, 3);
      const lvl4w0 = c(D, 3) && h(D, 2) && h(E, 3) && h(E, 2) && h(F, 3) && h(F, 2) && c(D0, 1) && h(D0, 0);
      const lvl4w1 = c(H, 3) && v(H, 0) && v(E, 3) && v(E, 0) && v(B, 3) && v(B, 0) && c(H0, 1) && v(H0, 2);

      const lvl5x0 = lvl4x0 && h(F0, 0) && h(F0, 1) && h(D1, 2) && h(D1, 3);
      const lvl5x1 = lvl4y0 && h(D0, 1) && h(D0, 0) && h(F1, 3) && h(F1, 2);
      const lvl5y0 = lvl4y1 && v(H0, 1) && v(H0, 2) && v(B1, 3) && v(B1, 0);
      const lvl5y1 = lvl4z1 && v(B0, 2) && v(B0, 1) && v(H1, 0) && v(H1, 3);
      const lvl5z0 = lvl4w0 && h(F0, 3) && h(F0, 2) && h(D1, 1) && h(D1, 0);
      const lvl5z1 = lvl4z0 && h(D0, 2) && h(D0, 3) && h(F1, 0) && h(F1, 1);
      const lvl5w0 = lvl4x1 && v(H0, 0) && v(H0, 3) && v(B1, 2) && v(B1, 1);
      const lvl5w1 = lvl4w1 && v(B0, 3) && v(B0, 0) && v(H1, 1) && v(H1, 2);

      const lvl6x0 = lvl5x1 && h(D1, 1) && h(D1, 0);
      const lvl6x1 = lvl5w1 && v(B1, 3) && v(B1, 0);
      const lvl6y0 = lvl5x0 && h(F1, 0) && h(F1, 1);
      const lvl6y1 = lvl5y1 && v(B1, 2) && v(B1, 1);
      const lvl6z0 = lvl5z0 && h(F1, 3) && h(F1, 2);
      const lvl6z1 = lvl5y0 && v(H1, 1) && v(H1, 2);
      const lvl6w0 = lvl5z1 && h(D1, 2) && h(D1, 3);
      const lvl6w1 = lvl5w0 && v(H1, 0) && v(H1, 3);

      const crnX =
        (lvl1x && o(E, 0)) || (lvl3x0 && o(E, 1)) || (lvl4x0 && o(D, 0)) || (lvl6x0 && o(F, 1))
          ? 5
          : lvl1x || (lvl3x1 && !o(E, 3)) || (lvl4x1 && !o(B, 0)) || (lvl6x1 && !o(H, 3))
            ? 1
            : lvl3x0
              ? 3
              : lvl3x1
                ? 7
                : lvl4x0
                  ? 2
                  : lvl4x1
                    ? 6
                    : lvl6x0
                      ? 4
                      : lvl6x1
                        ? 8
                        : 0;
      const crnY =
        (lvl1y && o(E, 1)) || (lvl3y0 && o(E, 0)) || (lvl4y0 && o(F, 1)) || (lvl6y0 && o(D, 0))
          ? 5
          : lvl1y || (lvl3y1 && !o(E, 2)) || (lvl4y1 && !o(B, 1)) || (lvl6y1 && !o(H, 2))
            ? 3
            : lvl3y0
              ? 1
              : lvl3y1
                ? 7
                : lvl4y0
                  ? 4
                  : lvl4y1
                    ? 6
                    : lvl6y0
                      ? 2
                      : lvl6y1
                        ? 8
                        : 0;
      const crnZ =
        (lvl1z && o(E, 2)) || (lvl3z0 && o(E, 3)) || (lvl4z0 && o(F, 2)) || (lvl6z0 && o(D, 3))
          ? 7
          : lvl1z || (lvl3z1 && !o(E, 1)) || (lvl4z1 && !o(H, 2)) || (lvl6z1 && !o(B, 1))
            ? 3
            : lvl3z0
              ? 1
              : lvl3z1
                ? 5
                : lvl4z0
                  ? 4
                  : lvl4z1
                    ? 8
                    : lvl6z0
                      ? 2
                      : lvl6z1
                        ? 6
                        : 0;
      const crnW =
        (lvl1w && o(E, 3)) || (lvl3w0 && o(E, 2)) || (lvl4w0 && o(D, 3)) || (lvl6w0 && o(F, 2))
          ? 7
          : lvl1w || (lvl3w1 && !o(E, 0)) || (lvl4w1 && !o(H, 3)) || (lvl6w1 && !o(B, 0))
            ? 1
            : lvl3w0
              ? 3
              : lvl3w1
                ? 5
                : lvl4w0
                  ? 2
                  : lvl4w1
                    ? 8
                    : lvl6w0
                      ? 4
                      : lvl6w1
                        ? 6
                        : 0;

      const midX =
        (lvl2x0 && o(E, 0)) || (lvl2x1 && o(E, 1)) || (lvl5x0 && o(D, 0)) || (lvl5x1 && o(F, 1))
          ? 5
          : lvl2x0
            ? 1
            : lvl2x1
              ? 3
              : lvl5x0
                ? 2
                : lvl5x1
                  ? 4
                  : c(E, 0) && c(D, 2) && c(E, 1) && c(F, 3)
                    ? o(E, 0)
                      ? o(E, 1)
                        ? 5
                        : 3
                      : 1
                    : 0;
      const midY =
        (lvl2y0 && !o(E, 1)) || (lvl2y1 && !o(E, 2)) || (lvl5y0 && !o(B, 1)) || (lvl5y1 && !o(H, 2))
          ? 3
          : lvl2y0
            ? 5
            : lvl2y1
              ? 7
              : lvl5y0
                ? 6
                : lvl5y1
                  ? 8
                  : c(E, 1) && c(B, 3) && c(E, 2) && c(H, 0)
                    ? !o(E, 1)
                      ? !o(E, 2)
                        ? 3
                        : 7
                      : 5
                    : 0;
      const midZ =
        (lvl2z0 && o(E, 3)) || (lvl2z1 && o(E, 2)) || (lvl5z0 && o(D, 3)) || (lvl5z1 && o(F, 2))
          ? 7
          : lvl2z0
            ? 1
            : lvl2z1
              ? 3
              : lvl5z0
                ? 2
                : lvl5z1
                  ? 4
                  : c(E, 2) && c(F, 0) && c(E, 3) && c(D, 1)
                    ? o(E, 2)
                      ? o(E, 3)
                        ? 7
                        : 1
                      : 3
                    : 0;
      const midW =
        (lvl2w0 && !o(E, 0)) || (lvl2w1 && !o(E, 3)) || (lvl5w0 && !o(B, 0)) || (lvl5w1 && !o(H, 3))
          ? 1
          : lvl2w0
            ? 5
            : lvl2w1
              ? 7
              : lvl5w0
                ? 6
                : lvl5w1
                  ? 8
                  : c(E, 3) && c(H, 1) && c(E, 0) && c(B, 2)
                    ? !o(E, 3)
                      ? !o(E, 0)
                        ? 1
                        : 5
                      : 7
                    : 0;

      const ox = x * 3;
      const oy = y * 3;
      writeSub(ox, oy, x, y, crnX);
      writeSub(ox + 1, oy, x, y, midX);
      writeSub(ox + 2, oy, x, y, crnY);
      writeSub(ox, oy + 1, x, y, midW);
      writeSub(ox + 1, oy + 1, x, y, 0);
      writeSub(ox + 2, oy + 1, x, y, midY);
      writeSub(ox, oy + 2, x, y, crnW);
      writeSub(ox + 1, oy + 2, x, y, midZ);
      writeSub(ox + 2, oy + 2, x, y, crnZ);
    }
  }
  return out;
}

function cubicWeights(t: number, out: Float32Array): void {
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = -0.5 * t + t2 - 0.5 * t3;
  out[1] = 1 - 2.5 * t2 + 1.5 * t3;
  out[2] = 0.5 * t + 2 * t2 - 1.5 * t3;
  out[3] = -0.5 * t2 + 0.5 * t3;
}

/**
 * Clean 4x RGBA8888 upscaler for 1x pixel-art thumbnails and icons:
 * blends single-pass ScaleFX 3x -> 4x on high-contrast structural contours (coastlines,
 * circle outlines, digits) with anti-ringing Catmull-Rom 4x on gentle interior gradients
 * so curves are crisp while organic shading never becomes faceted.
 */
export function upscalePixelRegion4x(rgb: Uint8Array, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const w4 = width * 4;
  const h4 = height * 4;
  const out = new Uint8ClampedArray(w4 * h4 * 4);
  if (width <= 0 || height <= 0) return out;

  const sfx3 = scalefx3xRgb(rgb, width, height);
  const w3 = width * 3;
  const h3 = height * 3;
  const wx = new Float32Array(4);
  const wy = new Float32Array(4);

  for (let y4 = 0; y4 < h4; y4++) {
    // 1x Catmull-Rom source coordinates
    const py1 = (y4 + 0.5) / 4 - 0.5;
    const by1 = Math.floor(py1);
    cubicWeights(py1 - by1, wy);
    const y10 = clampIndex(by1 - 1, height) * width;
    const y11 = clampIndex(by1, height) * width;
    const y12 = clampIndex(by1 + 1, height) * width;
    const y13 = clampIndex(by1 + 2, height) * width;

    // 3x bilinear ScaleFX source coordinates
    const py3 = ((y4 + 0.5) * 3) / 4 - 0.5;
    const by3 = Math.floor(py3);
    const fy3 = py3 - by3;
    const sy30 = clampIndex(by3, h3) * w3;
    const sy31 = clampIndex(by3 + 1, h3) * w3;

    for (let x4 = 0; x4 < w4; x4++) {
      const px1 = (x4 + 0.5) / 4 - 0.5;
      const bx1 = Math.floor(px1);
      cubicWeights(px1 - bx1, wx);
      const x10 = clampIndex(bx1 - 1, width);
      const x11 = clampIndex(bx1, width);
      const x12 = clampIndex(bx1 + 1, width);
      const x13 = clampIndex(bx1 + 2, width);

      const rows = [y10, y11, y12, y13];
      const cols = [x10, x11, x12, x13];
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let loR = 255;
      let loG = 255;
      let loB = 255;
      let hiR = 0;
      let hiG = 0;
      let hiB = 0;

      for (let ky = 0; ky < 4; ky++) {
        const wyv = wy[ky]!;
        const rOff = rows[ky]!;
        const centralY = ky === 1 || ky === 2;
        for (let kx = 0; kx < 4; kx++) {
          const w = wyv * wx[kx]!;
          const p = (rOff + cols[kx]!) * 3;
          const vr = rgb[p]!;
          const vg = rgb[p + 1]!;
          const vb = rgb[p + 2]!;
          sr += vr * w;
          sg += vg * w;
          sb += vb * w;
          if (centralY && (kx === 1 || kx === 2)) {
            if (vr < loR) loR = vr;
            if (vg < loG) loG = vg;
            if (vb < loB) loB = vb;
            if (vr > hiR) hiR = vr;
            if (vg > hiG) hiG = vg;
            if (vb > hiB) hiB = vb;
          }
        }
      }

      const crR = sr < loR ? loR : sr > hiR ? hiR : sr;
      const crG = sg < loG ? loG : sg > hiG ? hiG : sg;
      const crB = sb < loB ? loB : sb > hiB ? hiB : sb;

      const span = Math.max(hiR - loR, hiG - loG, hiB - loB);
      const wSfx = span <= 45 ? 0 : span >= 130 ? 0.85 : ((span - 45) / 85) * 0.85;

      const dst = (y4 * w4 + x4) * 4;
      if (wSfx <= 0) {
        out[dst] = Math.round(crR);
        out[dst + 1] = Math.round(crG);
        out[dst + 2] = Math.round(crB);
        out[dst + 3] = 255;
        continue;
      }

      const px3 = ((x4 + 0.5) * 3) / 4 - 0.5;
      const bx3 = Math.floor(px3);
      const fx3 = px3 - bx3;
      const sx30 = clampIndex(bx3, w3);
      const sx31 = clampIndex(bx3 + 1, w3);

      const p00 = (sy30 + sx30) * 3;
      const p01 = (sy30 + sx31) * 3;
      const p10 = (sy31 + sx30) * 3;
      const p11 = (sy31 + sx31) * 3;
      const w00 = (1 - fx3) * (1 - fy3);
      const w01 = fx3 * (1 - fy3);
      const w10 = (1 - fx3) * fy3;
      const w11 = fx3 * fy3;

      const fxR = sfx3[p00]! * w00 + sfx3[p01]! * w01 + sfx3[p10]! * w10 + sfx3[p11]! * w11;
      const fxG = sfx3[p00 + 1]! * w00 + sfx3[p01 + 1]! * w01 + sfx3[p10 + 1]! * w10 + sfx3[p11 + 1]! * w11;
      const fxB = sfx3[p00 + 2]! * w00 + sfx3[p01 + 2]! * w01 + sfx3[p10 + 2]! * w10 + sfx3[p11 + 2]! * w11;

      const inv = 1 - wSfx;
      out[dst] = Math.round(fxR * wSfx + crR * inv);
      out[dst + 1] = Math.round(fxG * wSfx + crG * inv);
      out[dst + 2] = Math.round(fxB * wSfx + crB * inv);
      out[dst + 3] = 255;
    }
  }
  return out;
}
