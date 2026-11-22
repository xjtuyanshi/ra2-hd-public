import type { ChromeAssets } from './uiAssets';
import { NUM_FONT, UI_FONT, type Rect } from './sidebarView';

export interface RadarTerrain {
  width: number;
  height: number;
  rgba: Uint8Array;
  revision: number;
}

export interface RadarBlip {
  kind: 'building' | 'unit';
  color: [number, number, number];
  local?: boolean;
  points?: readonly { x: number; y: number }[];
  x: number;
  y: number;
}

export interface RadarEvent {
  corners: readonly [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
  ];
  brightColor: [number, number, number];
  darkColor: [number, number, number];
  progress: number;
}

export interface RadarScoreRow {
  name: string;
  kills: number;
  color: [number, number, number];
  defeated: boolean;
}

export interface RadarState {
  mode: 'emblem' | 'anim' | 'minimap' | 'scoreboard' | 'native';
  animFrame: number;
  mapRect: Rect | null;
  viewRect: Rect | null;
  outlineColor: [number, number, number];
  terrain: RadarTerrain | null;
  blips: RadarBlip[];
  events: RadarEvent[];
  scoreboard?: {
    playerHeader: string;
    killsHeader: string;
    rows: RadarScoreRow[];
  } | null;
}

type OffscreenSurface = OffscreenCanvas | HTMLCanvasElement;

interface CachedTerrainSurface {
  surface: OffscreenSurface;
  width: number;
  height: number;
  revision: number;
  source: Uint8Array;
}

let cachedTerrainSurface: CachedTerrainSurface | null = null;

function createSurface(width: number, height: number): OffscreenSurface | null {
  try {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    }
  } catch {
    // Headless unit-test mocks without OffscreenCanvas/ImageData fall back gracefully.
  }
  return null;
}

function getTerrainSurface(terrain: RadarTerrain): OffscreenSurface | null {
  if (terrain.width <= 0 || terrain.height <= 0 || terrain.rgba.length !== terrain.width * terrain.height * 4) {
    return null;
  }
  if (
    cachedTerrainSurface &&
    cachedTerrainSurface.width === terrain.width &&
    cachedTerrainSurface.height === terrain.height &&
    cachedTerrainSurface.revision === terrain.revision &&
    cachedTerrainSurface.source === terrain.rgba
  ) {
    return cachedTerrainSurface.surface;
  }
  let surface = cachedTerrainSurface?.surface ?? null;
  if (!surface || surface.width !== terrain.width || surface.height !== terrain.height) {
    surface = createSurface(terrain.width, terrain.height);
  }
  if (!surface) return null;
  const ctx = surface.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx || typeof ImageData === 'undefined') return null;
  const clamped = new Uint8ClampedArray(terrain.rgba.buffer, terrain.rgba.byteOffset, terrain.rgba.byteLength);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(clamped), terrain.width, terrain.height), 0, 0);
  cachedTerrainSurface = {
    surface,
    width: terrain.width,
    height: terrain.height,
    revision: terrain.revision,
    source: terrain.rgba,
  };
  return surface;
}

const rgbCss = ([r, g, b]: readonly [number, number, number]): string => `rgb(${r},${g},${b})`;

function without(rect: Rect, hole: Rect): Rect[] {
  const left = Math.max(rect.x, hole.x);
  const right = Math.min(rect.x + rect.width, hole.x + hole.width);
  const top = Math.max(rect.y, hole.y);
  const bottom = Math.min(rect.y + rect.height, hole.y + hole.height);
  if (right <= left || bottom <= top) return [rect];
  return [
    { x: rect.x, y: rect.y, width: rect.width, height: top - rect.y },
    { x: rect.x, y: bottom, width: rect.width, height: rect.y + rect.height - bottom },
    { x: rect.x, y: top, width: left - rect.x, height: bottom - top },
    { x: right, y: top, width: rect.x + rect.width - right, height: bottom - top },
  ].filter((r) => r.width > 0 && r.height > 0);
}

/**
 * Whether `#hd-ui` has every asset needed to replace the native radar aperture for this frame.
 * Campaign radar movies (`mode === 'native'`) and unloaded optional atlases keep the native aperture intact.
 */
export function isHdRadarReady(radar: RadarState | null | undefined, chrome: ChromeAssets | null): boolean {
  if (!radar || radar.mode === 'native' || !chrome) return false;
  if (radar.mode === 'anim' && radar.animFrame >= 1 && radar.animFrame <= 31) {
    return !!chrome.radarAnim?.frames.some((f) => f.frame === radar.animFrame);
  }
  if (radar.mode === 'minimap' || radar.mode === 'scoreboard' || (radar.mode === 'anim' && radar.animFrame >= 32)) {
    return !!chrome.radar?.frames.some((f) => f.state === 'frame');
  }
  return true;
}

/** Draw the complete HD radar state inside an already `scale`-transformed 2D context. */
export function drawRadar(
  ctx: CanvasRenderingContext2D,
  radar: RadarState,
  layout: { sidebar: Rect; radar: Rect },
  chrome: ChromeAssets | null,
  scale: number,
): void {
  const snap = (v: number) => Math.round(v * scale) / scale;
  const snapRect = (r: Rect): Rect => ({
    x: snap(r.x),
    y: snap(r.y),
    width: snap(r.x + r.width) - snap(r.x),
    height: snap(r.y + r.height) - snap(r.y),
  });
  const plateRect: Rect = {
    x: layout.sidebar.x,
    y: layout.radar.y - 1,
    width: layout.sidebar.width,
    height: layout.radar.height + 2,
  };
  const apertureInflated: Rect = {
    x: layout.radar.x - 1,
    y: layout.radar.y - 1,
    width: layout.radar.width + 2,
    height: layout.radar.height + 2,
  };
  // Cover the entire 3x radar.png frame cutout (x=14..154 in sidebar pixels) and the live aperture so the closed
  // sidebar piece underneath never bleeds through the 2-frame-pixel left bevel offset on Soviet/Yuri chrome.
  const screenLeft = Math.min(layout.sidebar.x + 14, apertureInflated.x);
  const screenRight = Math.max(layout.sidebar.x + 154, apertureInflated.x + apertureInflated.width);
  const screenBacking: Rect = {
    x: screenLeft,
    y: apertureInflated.y,
    width: screenRight - screenLeft,
    height: apertureInflated.height,
  };

  if (radar.mode === 'emblem') {
    const logo = chrome?.radar?.frames.find((f) => f.state === 'logo')?.rect;
    if (chrome?.radar && logo) {
      const target = snapRect(layout.radar);
      ctx.drawImage(
        chrome.radar.bitmap,
        logo.x,
        logo.y,
        logo.width,
        logo.height,
        target.x,
        target.y,
        target.width,
        target.height,
      );
    }
    return;
  }

  if (radar.mode === 'anim' && radar.animFrame >= 1 && radar.animFrame <= 31) {
    const anim = chrome?.radarAnim;
    const frame = anim?.frames.find((f) => f.frame === radar.animFrame)?.rect;
    if (anim && frame) {
      const target = snapRect(plateRect);
      ctx.drawImage(
        anim.bitmap,
        frame.x,
        frame.y,
        frame.width,
        frame.height,
        target.x,
        target.y,
        target.width,
        target.height,
      );
    }
    return;
  }

  // Open screen states: animFrame 32, minimap, or scoreboard.
  const backing = snapRect(screenBacking);
  ctx.fillStyle = '#000000';
  ctx.fillRect(backing.x, backing.y, backing.width, backing.height);

  const frameSource = chrome?.radar?.frames.find((f) => f.state === 'frame')?.rect;
  if (chrome?.radar && frameSource) {
    const target = snapRect(plateRect);
    ctx.save();
    ctx.beginPath();
    for (const r of without(target, snapRect(apertureInflated))) ctx.rect(r.x, r.y, r.width, r.height);
    ctx.clip();
    ctx.drawImage(
      chrome.radar.bitmap,
      frameSource.x,
      frameSource.y,
      frameSource.width,
      frameSource.height,
      target.x,
      target.y,
      target.width,
      target.height,
    );
    ctx.restore();
  }

  if (radar.mode === 'anim') return;

  if (radar.mode === 'scoreboard') {
    const sb = radar.scoreboard;
    if (!sb) return;
    const clipBox = snapRect(layout.radar);
    ctx.save();
    ctx.beginPath();
    ctx.rect(clipBox.x, clipBox.y, clipBox.width, clipBox.height);
    ctx.clip();
    ctx.textBaseline = 'top';
    ctx.font = `700 7.5px ${UI_FONT}`;
    ctx.fillStyle = '#f4f1e8';
    ctx.textAlign = 'left';
    ctx.fillText(sb.playerHeader, snap(layout.radar.x + 2), snap(layout.radar.y + 2));
    ctx.textAlign = 'right';
    ctx.fillText(sb.killsHeader, snap(layout.radar.x + layout.radar.width - 2), snap(layout.radar.y + 2));

    const sepY = snap(layout.radar.y + 10.5);
    ctx.fillStyle = 'rgba(244,241,232,0.55)';
    ctx.fillRect(snap(layout.radar.x + 1), sepY, snap(layout.radar.width - 2), Math.max(1 / scale, snap(0.75)));

    let rowY = layout.radar.y + 13;
    for (const row of sb.rows) {
      if (rowY + 8 > layout.radar.y + layout.radar.height) break;
      const color = rgbCss(row.color);
      ctx.font = `700 7.5px ${UI_FONT}`;
      ctx.textAlign = 'left';
      ctx.strokeStyle = '#05070a';
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.strokeText(row.name, snap(layout.radar.x + 2), snap(rowY), layout.radar.width - 28);
      ctx.fillStyle = color;
      ctx.fillText(row.name, snap(layout.radar.x + 2), snap(rowY), layout.radar.width - 28);

      const killsText = String(row.kills);
      ctx.font = `700 8px ${NUM_FONT}`;
      ctx.textAlign = 'right';
      ctx.strokeText(killsText, snap(layout.radar.x + layout.radar.width - 2), snap(rowY));
      ctx.fillText(killsText, snap(layout.radar.x + layout.radar.width - 2), snap(rowY));
      rowY += 9;
    }
    ctx.restore();
    return;
  }

  // Minimap mode: terrain -> building footprints -> unit dots -> radar events -> map border & viewport rectangle.
  const px = 1 / scale;
  const strokeSnap = (r: Rect) => {
    const b = snapRect(r);
    const lw = Math.max(px, Math.round(scale) / scale);
    return {
      x: b.x + lw / 2,
      y: b.y + lw / 2,
      width: Math.max(0, b.width - lw),
      height: Math.max(0, b.height - lw),
      lw,
    };
  };

  if (radar.mapRect) {
    const mapBox = snapRect(radar.mapRect);
    ctx.save();
    ctx.beginPath();
    ctx.rect(mapBox.x, mapBox.y, mapBox.width, mapBox.height);
    ctx.clip();

    if (radar.terrain) {
      const surface = getTerrainSurface(radar.terrain);
      if (surface) {
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'low';
        ctx.drawImage(
          surface,
          0,
          0,
          radar.terrain.width,
          radar.terrain.height,
          mapBox.x,
          mapBox.y,
          mapBox.width,
          mapBox.height,
        );
        ctx.restore();
      }
    }

    const dotSpan = Math.max(px, Math.round(scale) / scale);
    for (const blip of radar.blips) {
      ctx.fillStyle = rgbCss(blip.color);
      if (blip.kind === 'building' && blip.points && blip.points.length >= 4) {
        const xs = blip.points.map((p) => p.x);
        const ys = blip.points.map((p) => p.y);
        const spanX = Math.max(...xs) - Math.min(...xs);
        const spanY = Math.max(...ys) - Math.min(...ys);
        if (spanX * scale < 2 || spanY * scale < 2) {
          const x = snap(blip.x - dotSpan / 2);
          const y = snap(blip.y - dotSpan / 2);
          ctx.fillRect(x, y, dotSpan, dotSpan);
        } else {
          ctx.beginPath();
          ctx.moveTo(blip.points[0]!.x, blip.points[0]!.y);
          for (let i = 1; i < blip.points.length; i++) {
            ctx.lineTo(blip.points[i]!.x, blip.points[i]!.y);
          }
          ctx.closePath();
          ctx.fill();
        }
      } else {
        const x = snap(blip.x - dotSpan / 2);
        const y = snap(blip.y - dotSpan / 2);
        ctx.fillRect(x, y, dotSpan, dotSpan);
      }
    }
    ctx.restore();
  }

  const apertureBox = snapRect(layout.radar);
  ctx.save();
  ctx.beginPath();
  ctx.rect(apertureBox.x, apertureBox.y, apertureBox.width, apertureBox.height);
  ctx.clip();

  if (radar.events.length > 0) {
    const lw = Math.max(px, Math.round(scale) / scale);
    ctx.lineWidth = lw;
    ctx.lineJoin = 'miter';
    for (const ev of radar.events) {
      const c = ev.corners;
      for (let i = 0; i < 4; i++) {
        const a = c[i]!;
        const b = c[(i + 1) % 4]!;
        if (Math.hypot(b.x - a.x, b.y - a.y) < 0.25) continue;
        const grad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
        // Reproduces RadarEventClass's pulsing bright->dark sweep along each rotating square edge.
        const t = Math.max(0.05, Math.min(0.95, ev.progress));
        grad.addColorStop(0, rgbCss(ev.darkColor));
        grad.addColorStop(t, rgbCss(ev.brightColor));
        grad.addColorStop(1, rgbCss(ev.darkColor));
        ctx.strokeStyle = grad;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
  }
  ctx.restore();

  const outlineCss = rgbCss(radar.outlineColor);
  if (radar.mapRect) {
    const outer = strokeSnap({
      x: radar.mapRect.x - 1,
      y: radar.mapRect.y - 1,
      width: radar.mapRect.width + 2,
      height: radar.mapRect.height + 2,
    });
    ctx.strokeStyle = outlineCss;
    ctx.lineWidth = outer.lw;
    ctx.strokeRect(outer.x, outer.y, outer.width, outer.height);
  }
  if (radar.viewRect) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(apertureBox.x, apertureBox.y, apertureBox.width, apertureBox.height);
    ctx.clip();
    const view = strokeSnap(radar.viewRect);
    ctx.strokeStyle = outlineCss;
    ctx.lineWidth = view.lw;
    ctx.strokeRect(view.x, view.y, view.width, view.height);
    ctx.restore();
  }
}
