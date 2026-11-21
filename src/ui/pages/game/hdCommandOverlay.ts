import type { GameCommandOverlay } from '../../../games/renderState';
import { drawCommandOverlay, placementArtDrawable } from '../../../../packages/hd-renderer/src/ui/commandOverlayView';
import { createUiAssets } from '../../../../packages/hd-renderer/src/ui/uiAssets';
import { devicePixelBox } from './devicePixelBox';

export interface HdCommandOverlay {
  update(overlay: GameCommandOverlay | null): void;
  /** Elements this layer can draw now; the bridge asks the game to drop its own drawing only for these. */
  capabilities(): { dragBand: boolean; placement: boolean; lines: boolean };
  setEnabled(on: boolean): void;
  dispose(): void;
}

/**
 * Development-only controller (`hd-cmd=1`). Draws the journalled command overlays on a canvas between the HD scene
 * and the native picture, at one buffer pixel per device pixel. The journal replaces the native drawing only while
 * the game applies the matching passthrough flags; a frame whose journal overflowed keeps the previous drawing.
 */
export function startHdCommandOverlay(host: {
  screen: HTMLCanvasElement;
  frameSize(): { width: number; height: number } | null;
}): HdCommandOverlay {
  const canvas = document.createElement('canvas');
  canvas.id = 'hd-cmd';
  Object.assign(canvas.style, { position: 'absolute', pointerEvents: 'none', zIndex: '0', display: 'none' });
  host.screen.parentElement!.insertBefore(canvas, host.screen);
  const ctx = canvas.getContext('2d');
  const assets = createUiAssets();
  let enabled = true;
  let disposed = false;
  let drawn: GameCommandOverlay | null = null;
  let boxKey = '';
  const draw = (overlay: GameCommandOverlay | null) => {
    const size = host.frameSize();
    if (disposed || !ctx || !size || !enabled || !overlay) {
      canvas.style.display = 'none';
      return;
    }
    const box = devicePixelBox(host.screen, size, window.devicePixelRatio || 1);
    const key = `${box.left},${box.top},${box.width},${box.height}`;
    if (key !== boxKey) {
      boxKey = key;
      Object.assign(canvas.style, box.style);
      canvas.width = box.width;
      canvas.height = box.height;
    }
    canvas.style.display = 'block';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawCommandOverlay(ctx, overlay, canvas.width / size.width, assets.place?.() ?? null);
  };
  return {
    update(overlay) {
      if (!overlay) return draw(null);
      if (overlay.overflow && drawn) return draw(drawn);
      drawn = overlay;
      draw(overlay);
    },
    capabilities() {
      return { dragBand: true, placement: placementArtDrawable(assets.place?.() ?? null), lines: true };
    },
    setEnabled(on) {
      enabled = on;
      draw(on ? drawn : null);
    },
    dispose() {
      disposed = true;
      assets.dispose();
      canvas.remove();
      drawn = null;
    },
  };
}
