import type { GameCommandOverlay } from '../../../games/renderState';
import { drawCommandOverlay, placementArtDrawable } from '../../../../packages/hd-renderer/src/ui/commandOverlayView';
import {
  createMarkSpriteCache,
  marksDrawable,
  type DrawnMarkGroup,
} from '../../../../packages/hd-renderer/src/ui/markView';
import { createUiAssets } from '../../../../packages/hd-renderer/src/ui/uiAssets';
import { devicePixelBox } from './devicePixelBox';

/** Frame-pixel point at which the HD view presents an object now, given the point the game drew its marks around. */
export type PresentedPoint = (owner: number, anchor: { x: number; y: number }) => { x: number; y: number } | null;

export interface HdCommandOverlay {
  update(overlay: GameCommandOverlay | null): void;
  /**
   * Elements this layer can draw now; the bridge asks the game to drop its own drawing only for these. `marks` needs
   * the mark art and, once marks arrive, art for every one of them.
   */
  capabilities(): { dragBand: boolean; placement: boolean; lines: boolean; marks: boolean };
  /**
   * Called after every HD frame: marks are redrawn where their objects are presented now. Costs nothing while the
   * overlay holds no marks or none of them moved.
   */
  present(presented: PresentedPoint | null): void;
  setEnabled(on: boolean): void;
  /** Last drawing's mark groups and cost (diagnostics and measurements). */
  stats(): { draws: number; lastMs: number; totalMs: number; groups: DrawnMarkGroup[]; scale: number };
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
  const sprites = createMarkSpriteCache();
  const createCanvas = (width: number, height: number) => {
    const sprite = document.createElement('canvas');
    sprite.width = width;
    sprite.height = height;
    return sprite;
  };
  let enabled = true;
  let disposed = false;
  let drawn: GameCommandOverlay | null = null;
  let presented: PresentedPoint | null = null;
  let marksBroken = false;
  let boxKey = '';
  /** Whether the canvas holds any drawing, and where the mark groups of the last drawing went. */
  let painted = false;
  let groups: DrawnMarkGroup[] = [];
  let groupKey = '';
  let scale = 0;
  let draws = 0,
    lastMs = 0,
    totalMs = 0;
  const empty = (overlay: GameCommandOverlay) =>
    !overlay.rectangles.length && !overlay.placementCells.length && !overlay.strokes.length && !overlay.marks?.length;
  const draw = (overlay: GameCommandOverlay | null) => {
    const size = host.frameSize();
    if (disposed || !ctx || !size || !enabled || !overlay) {
      canvas.style.display = 'none';
      painted = false;
      groupKey = '';
      return;
    }
    const box = devicePixelBox(host.screen, size, window.devicePixelRatio || 1);
    const key = `${box.left},${box.top},${box.width},${box.height}`;
    if (key !== boxKey) {
      boxKey = key;
      Object.assign(canvas.style, box.style);
      canvas.width = box.width;
      canvas.height = box.height;
      painted = false;
    }
    canvas.style.display = 'block';
    // Nothing to draw over nothing drawn: the usual frame of a match costs no canvas work at all.
    if (empty(overlay) && !painted) return;
    const started = performance.now();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    scale = canvas.width / size.width;
    const art = assets.marks?.() ?? null;
    groups = [];
    drawCommandOverlay(
      ctx,
      overlay,
      scale,
      assets.place?.() ?? null,
      art ? { art, cache: sprites, createCanvas, presented, drawn: groups } : null,
    );
    painted = !empty(overlay);
    groupKey = groups.map((group) => `${group.x},${group.y}`).join(';');
    lastMs = performance.now() - started;
    totalMs += lastMs;
    draws++;
  };
  /** Device positions the mark groups would take now, without drawing: equal to the last drawing means no work. */
  const movedGroups = () => {
    const size = host.frameSize();
    if (!drawn?.marks?.length || !groups.length || !size || !presented) return false;
    let index = 0;
    let key = '';
    const marks = drawn.marks;
    for (let start = 0; start < marks.length && index < groups.length; ) {
      let end = start + 1;
      while (end < marks.length && marks[end]!.owner === marks[start]!.owner) end++;
      const first = marks[start]!;
      const group = groups[index++]!;
      const at = first.anchor ? presented(first.owner, first.anchor) : null;
      const moveX = at && first.anchor ? at.x - first.anchor.x : 0,
        moveY = at && first.anchor ? at.y - first.anchor.y : 0;
      key += `${index > 1 ? ';' : ''}${group.x + Math.round((moveX - group.moveX) * scale)},${group.y + Math.round((moveY - group.moveY) * scale)}`;
      start = end;
    }
    return key !== groupKey;
  };
  return {
    update(overlay) {
      const art = assets.marks?.() ?? null;
      // A mark without art would oscillate (the game draws it, the journal empties, the flag returns): give the
      // health bars back to the game for the rest of the session.
      if (overlay?.marks?.length && art && !marksDrawable(overlay.marks, art)) marksBroken = true;
      if (!overlay) return draw(null);
      if (overlay.overflow && drawn) return draw(drawn);
      drawn = overlay;
      draw(overlay);
    },
    capabilities() {
      const art = assets.marks?.() ?? null;
      return {
        dragBand: true,
        placement: placementArtDrawable(assets.place?.() ?? null),
        lines: true,
        marks: !!art && !marksBroken,
      };
    },
    present(next) {
      presented = next;
      if (enabled && !disposed && painted && movedGroups()) draw(drawn);
    },
    setEnabled(on) {
      enabled = on;
      draw(on ? drawn : null);
    },
    stats() {
      return { draws, lastMs, totalMs, groups: groups.map((group) => ({ ...group })), scale };
    },
    dispose() {
      disposed = true;
      assets.dispose();
      canvas.remove();
      sprites.sprites.clear();
      drawn = null;
    },
  };
}
