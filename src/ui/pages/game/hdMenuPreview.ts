import type { MenuControlSnapshot, MenuSnapshot } from '../../../vm86/menuSnapshot';
import type { VmFrame } from '../../../vm86/win32';
import { extractFrameRgbRegion, hashFrameRegion, upscalePixelRegion4x } from '../../../graphics/pixelRegionUpscale';
import { YR_SETUP_FLAG_ICONS, yrSetupRowFlagFallback, type YrSetupFlagIcon } from '../../../games/yr/hdMenus';

type Rect = MenuControlSnapshot['rect'];

export interface SetupFlagsManifest {
  file: string;
  scale: number;
  size: [number, number];
  icons: Record<string, [number, number]>;
}

export function validSetupFlagsManifest(
  value: unknown,
  validFile: (file: string) => boolean,
): value is SetupFlagsManifest {
  if (!value || typeof value !== 'object') return false;
  const spec = value as Partial<SetupFlagsManifest>;
  if (
    typeof spec.file !== 'string' ||
    !validFile(spec.file) ||
    !Number.isInteger(spec.scale) ||
    spec.scale! < 1 ||
    spec.scale! > 8 ||
    !Array.isArray(spec.size) ||
    spec.size.length !== 2 ||
    !spec.size.every((n) => Number.isInteger(n) && n > 0 && n <= 128) ||
    !spec.icons ||
    typeof spec.icons !== 'object' ||
    Array.isArray(spec.icons)
  )
    return false;
  const entries = Object.entries(spec.icons);
  if (!entries.length) return false;
  return entries.every(
    ([key, pos]) =>
      YR_SETUP_FLAG_ICONS.includes(key as YrSetupFlagIcon) &&
      Array.isArray(pos) &&
      pos.length === 2 &&
      pos.every((n) => Number.isInteger(n) && n >= 0),
  );
}

interface FlagTemplate {
  key: YrSetupFlagIcon;
  width: number;
  height: number;
  /** Interleaved [x, y, r, g, b] for interior opaque 1x pixels. */
  samples: Int16Array;
}

type CachedPreview = {
  hash: number;
  width: number;
  height: number;
  surface: OffscreenCanvas;
};

type CachedFlag =
  | { hash: number; kind: 'icon'; icon: YrSetupFlagIcon }
  | { hash: number; kind: 'blank' }
  | { hash: number; kind: 'custom'; width: number; height: number; surface: OffscreenCanvas };

export interface HdMenuPreviewRenderer {
  drawPreview(
    ctx: CanvasRenderingContext2D,
    controlId: number,
    rect: Rect,
    frame: VmFrame | null | undefined,
    verified: boolean,
  ): boolean;
  drawSetupFlag(
    ctx: CanvasRenderingContext2D,
    snapshot: MenuSnapshot,
    control: MenuControlSnapshot,
    frame: VmFrame | null | undefined,
    verified: boolean,
  ): boolean;
  dispose(): void;
}

/**
 * Extract 1x interior RGB templates directly from the loaded 4x `setup-flags` atlas
 * so runtime matching against `displayedFrame` is completely language-independent.
 */
function buildFlagTemplates(spec: SetupFlagsManifest, bitmap: ImageBitmap): FlagTemplate[] {
  if (typeof OffscreenCanvas !== 'function') return [];
  const [iconW, iconH] = spec.size;
  const cellW = iconW * spec.scale;
  const cellH = iconH * spec.scale;
  for (const [ox, oy] of Object.values(spec.icons)) {
    if (ox + cellW > bitmap.width || oy + cellH > bitmap.height) return [];
  }
  const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
  const sctx = surface.getContext('2d', { willReadFrequently: true });
  if (!sctx || typeof sctx.drawImage !== 'function' || typeof sctx.getImageData !== 'function') return [];
  sctx.drawImage(bitmap, 0, 0);
  let image: ImageData;
  try {
    image = sctx.getImageData(0, 0, bitmap.width, bitmap.height);
  } catch {
    return [];
  }
  if (!image?.data || image.data.length < bitmap.width * bitmap.height * 4) return [];

  const templates: FlagTemplate[] = [];
  const sampleRows = Math.min(iconH, 21);
  const subLo = Math.floor(spec.scale / 4);
  const subHi = Math.max(subLo + 1, spec.scale - subLo);

  for (const key of YR_SETUP_FLAG_ICONS) {
    const origin = spec.icons[key];
    if (!origin) continue;
    const [ox, oy] = origin;
    const list: number[] = [];
    for (let y = 0; y < sampleRows; y++) {
      for (let x = 0; x < iconW; x++) {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumA = 0;
        let count = 0;
        for (let sy = subLo; sy < subHi; sy++) {
          for (let sx = subLo; sx < subHi; sx++) {
            const p = ((oy + y * spec.scale + sy) * bitmap.width + (ox + x * spec.scale + sx)) * 4;
            sumR += image.data[p]!;
            sumG += image.data[p + 1]!;
            sumB += image.data[p + 2]!;
            sumA += image.data[p + 3]!;
            count++;
          }
        }
        if (count > 0 && sumA / count >= 240) {
          list.push(x, y, Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count));
        }
      }
    }
    if (list.length >= 25) {
      templates.push({ key, width: iconW, height: iconH, samples: Int16Array.from(list) });
    }
  }
  return templates;
}

function buildUpscaledSurface(
  rgb: Uint8Array,
  width: number,
  height: number,
  reuse?: OffscreenCanvas,
): OffscreenCanvas | null {
  if (typeof OffscreenCanvas !== 'function' || typeof ImageData !== 'function') return null;
  const w4 = width * 4;
  const h4 = height * 4;
  const surface = reuse && reuse.width === w4 && reuse.height === h4 ? reuse : new OffscreenCanvas(w4, h4);
  const sctx = surface.getContext('2d');
  if (!sctx || typeof sctx.putImageData !== 'function') return null;
  const pixels = upscalePixelRegion4x(rgb, width, height);
  sctx.putImageData(new ImageData(pixels, w4, h4), 0, 0);
  return surface;
}

function drawSurfaceHighQuality(ctx: CanvasRenderingContext2D, source: CanvasImageSource, r: Rect): void {
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, r.x, r.y, r.width, r.height);
  ctx.restore();
}

export function createHdMenuPreviewRenderer(
  flags?: { spec: SetupFlagsManifest; bitmap: ImageBitmap } | null,
): HdMenuPreviewRenderer {
  const templates = flags ? buildFlagTemplates(flags.spec, flags.bitmap) : [];
  const previewCache = new Map<number, CachedPreview>();
  const flagCache = new Map<number, CachedFlag>();

  const drawAtlasIcon = (ctx: CanvasRenderingContext2D, icon: YrSetupFlagIcon, r: Rect): boolean => {
    if (!flags) return false;
    const origin = flags.spec.icons[icon];
    if (!origin) return false;
    const [iconW, iconH] = flags.spec.size;
    const scale = flags.spec.scale;
    const [sx, sy] = origin;
    const drawW = Math.min(iconW, r.width);
    const drawH = Math.min(iconH, r.height);
    const dx = r.x + Math.floor((r.width - iconW) / 2);
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y, r.width, r.height);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(flags.bitmap, sx, sy, drawW * scale, drawH * scale, dx, r.y, drawW, drawH);
    ctx.restore();
    return true;
  };

  const paintCachedFlag = (ctx: CanvasRenderingContext2D, entry: CachedFlag, r: Rect): boolean => {
    if (entry.kind === 'blank') return true;
    if (entry.kind === 'icon') return drawAtlasIcon(ctx, entry.icon, r);
    drawSurfaceHighQuality(ctx, entry.surface, r);
    return true;
  };

  return {
    drawPreview(ctx, controlId, r, frame, verified) {
      const existing = previewCache.get(controlId);
      if (!verified || !frame) {
        if (existing && existing.width === r.width && existing.height === r.height) {
          drawSurfaceHighQuality(ctx, existing.surface, r);
          return true;
        }
        return false;
      }
      const hash = hashFrameRegion(frame, r);
      if (hash === null) {
        if (existing && existing.width === r.width && existing.height === r.height) {
          drawSurfaceHighQuality(ctx, existing.surface, r);
          return true;
        }
        return false;
      }
      if (existing && existing.hash === hash && existing.width === r.width && existing.height === r.height) {
        drawSurfaceHighQuality(ctx, existing.surface, r);
        return true;
      }
      const extracted = extractFrameRgbRegion(frame, r);
      if (!extracted) return false;
      const surface = buildUpscaledSurface(extracted.rgb, r.width, r.height, existing?.surface);
      if (!surface) return false;
      previewCache.set(controlId, { hash, width: r.width, height: r.height, surface });
      drawSurfaceHighQuality(ctx, surface, r);
      return true;
    },

    drawSetupFlag(ctx, snapshot, control, frame, verified) {
      const r = control.rect;
      const existing = flagCache.get(control.id);
      if (!verified) {
        if (existing) return paintCachedFlag(ctx, existing, r);
        const fallback = flags ? yrSetupRowFlagFallback(snapshot, control.id) : null;
        return fallback ? drawAtlasIcon(ctx, fallback, r) : false;
      }

      if (frame) {
        const hash = hashFrameRegion(frame, r);
        if (hash !== null) {
          if (existing && existing.hash === hash) return paintCachedFlag(ctx, existing, r);
          const extracted = extractFrameRgbRegion(frame, r);
          if (extracted) {
            if (flags && templates.length > 0) {
              const ox = Math.max(0, Math.floor((r.width - flags.spec.size[0]) / 2));
              let bestIcon: YrSetupFlagIcon | null = null;
              let bestDiff = Infinity;
              for (const tmpl of templates) {
                const s = tmpl.samples;
                let err = 0;
                let count = 0;
                for (let i = 0; i < s.length; i += 5) {
                  const tx = ox + s[i]!;
                  const ty = s[i + 1]!;
                  if (tx < 0 || tx >= r.width || ty < 0 || ty >= r.height) continue;
                  const p = (ty * r.width + tx) * 3;
                  err +=
                    Math.abs(extracted.rgb[p]! - s[i + 2]!) +
                    Math.abs(extracted.rgb[p + 1]! - s[i + 3]!) +
                    Math.abs(extracted.rgb[p + 2]! - s[i + 4]!);
                  count += 3;
                }
                if (count > 0) {
                  const mean = err / count;
                  if (mean < bestDiff) {
                    bestDiff = mean;
                    bestIcon = tmpl.key;
                  }
                }
              }
              if (bestIcon && bestDiff <= 22) {
                const next: CachedFlag = { hash, kind: 'icon', icon: bestIcon };
                flagCache.set(control.id, next);
                return paintCachedFlag(ctx, next, r);
              }
              // Check whether the native slot is simply blank setup sky gradient (low RGB variance).
              let minR = 255,
                minG = 255,
                minB = 255,
                maxR = 0,
                maxG = 0,
                maxB = 0;
              for (let p = 0; p < extracted.rgb.length; p += 3) {
                const cr = extracted.rgb[p]!,
                  cg = extracted.rgb[p + 1]!,
                  cb = extracted.rgb[p + 2]!;
                if (cr < minR) minR = cr;
                if (cg < minG) minG = cg;
                if (cb < minB) minB = cb;
                if (cr > maxR) maxR = cr;
                if (cg > maxG) maxG = cg;
                if (cb > maxB) maxB = cb;
              }
              if (Math.max(maxR - minR, maxG - minG, maxB - minB) <= 24) {
                const next: CachedFlag = { hash, kind: 'blank' };
                flagCache.set(control.id, next);
                return true;
              }
            } else if (flags) {
              // Atlas loaded in an environment without getImageData template extraction: use verified combobox row.
              const fallback = yrSetupRowFlagFallback(snapshot, control.id);
              if (fallback) {
                const next: CachedFlag = { hash, kind: 'icon', icon: fallback };
                flagCache.set(control.id, next);
                return paintCachedFlag(ctx, next, r);
              }
            }
            const reuse = existing?.kind === 'custom' ? existing.surface : undefined;
            const surface = buildUpscaledSurface(extracted.rgb, r.width, r.height, reuse);
            if (surface) {
              const next: CachedFlag = { hash, kind: 'custom', width: r.width, height: r.height, surface };
              flagCache.set(control.id, next);
              return paintCachedFlag(ctx, next, r);
            }
          }
        }
      }

      if (flags) {
        const fallback = yrSetupRowFlagFallback(snapshot, control.id);
        if (fallback) return drawAtlasIcon(ctx, fallback, r);
      }
      return false;
    },

    dispose() {
      previewCache.clear();
      flagCache.clear();
    },
  };
}
