import type { GameCommandOverlay } from '../../../games/renderState';
import {
  createGlyphSpriteCache,
  drawCommandOverlay,
  placementArtDrawable,
  type BuildingGhostSprite,
} from '../../../../packages/hd-renderer/src/ui/commandOverlayView';
import {
  createMarkSpriteCache,
  marksDrawable,
  type DrawnMarkGroup,
} from '../../../../packages/hd-renderer/src/ui/markView';
import { createUiAssets } from '../../../../packages/hd-renderer/src/ui/uiAssets';
import { devicePixelBox } from './devicePixelBox';
import { FreshDragBand } from './freshDragBand';

/** Frame-pixel point at which the HD view presents an object now, given the point the game drew its marks around. */
export type PresentedPoint = (owner: number, anchor: { x: number; y: number }) => { x: number; y: number } | null;

export interface HdCommandPresentation {
  presented?: PresentedPoint | null;
  objectShift?: ((owner: number) => { dx: number; dy: number } | null) | null;
  pointShift?: ((x: number, y: number) => { dx: number; dy: number } | null) | null;
  markLight?: ((x: number, y: number) => number) | null;
  ghostSprite?: ((type: string, frame: number, colorIndex: number) => BuildingGhostSprite | null) | null;
  ghostRevision?: number;
}

export interface HdCommandCapabilities {
  dragBand: boolean;
  placement: boolean;
  lines: boolean;
  marks: boolean;
  controlGroups: boolean;
  primaryLabel: boolean;
  veterancy: boolean;
  unitPips: boolean;
  mindControlLines: boolean;
  buildingGhost: boolean;
  planningLines: boolean;
  tacticalText: boolean;
}

export interface HdCommandOverlay {
  update(overlay: GameCommandOverlay | null): void;
  /**
   * Elements this layer can draw now; the bridge asks the game to drop its own drawing only for these. `marks` needs
   * the mark art and, once marks arrive, art for every one of them.
   */
  capabilities(): HdCommandCapabilities;
  /**
   * Called after every HD frame: marks and mobile command overlays are redrawn where their objects are presented now.
   * Costs nothing while the overlay holds no marks/mobile elements or none of them moved.
   */
  present(next: PresentedPoint | HdCommandPresentation | null): void;
  setEnabled(on: boolean): void;
  /** Development review/rollback switch; does not change guest input or selection. */
  setFreshDragBand(on: boolean): void;
  /** Last drawing's mark groups and cost (diagnostics and measurements). */
  stats(): { draws: number; lastMs: number; totalMs: number; groups: DrawnMarkGroup[]; scale: number };
  dispose(): void;
}

/**
 * Development-only controller (`hd-cmd=1`). Draws the journalled command overlays on a canvas between the HD scene
 * and the native picture, at one buffer pixel per device pixel. The journal replaces the native drawing only while
 * the game applies the matching passthrough flags; a frame whose journal overflowed keeps the previous drawing.
 */
export function startHdCommandOverlay(
  host: {
    screen: HTMLCanvasElement;
    frameSize(): { width: number; height: number } | null;
    pointerPosition?(): Readonly<{ x: number; y: number }> | null;
  },
  options: { freshDragBand?: boolean } = {},
): HdCommandOverlay {
  const canvas = document.createElement('canvas');
  canvas.id = 'hd-cmd';
  Object.assign(canvas.style, { position: 'absolute', pointerEvents: 'none', zIndex: '0', display: 'none' });
  host.screen.parentElement!.insertBefore(canvas, host.screen);
  const ctx = canvas.getContext('2d');
  const assets = createUiAssets();
  // Start loading the cursor badge atlas ahead of Hold-Z / Guard / Attack-Move use.
  assets.cursor(0);
  const sprites = createMarkSpriteCache();
  const glyphs = createGlyphSpriteCache();
  const createCanvas = (width: number, height: number) => {
    const sprite = document.createElement('canvas');
    sprite.width = width;
    sprite.height = height;
    return sprite;
  };
  let enabled = true;
  let disposed = false;
  let freshDragBand = options.freshDragBand ?? false;
  const drag = new FreshDragBand();
  let drawn: GameCommandOverlay | null = null;
  let presentation: HdCommandPresentation = {};
  let marksBroken = false;
  let boxKey = '';
  /** Whether the canvas holds any drawing, and where the mark groups and mobile overlays of the last drawing went. */
  let painted = false;
  let groups: DrawnMarkGroup[] = [];
  let motionKey = '';
  let lastGhostRevision = 0;
  let scale = 0;
  let draws = 0,
    lastMs = 0,
    totalMs = 0;
  const empty = (overlay: GameCommandOverlay) =>
    !overlay.rectangles.length &&
    !overlay.placementCells.length &&
    !overlay.strokes.length &&
    !overlay.marks?.length &&
    !overlay.texts?.length &&
    !overlay.buildingGhost?.length;
  const computeMotionKey = (overlay: GameCommandOverlay | null) => {
    if (!overlay || !(scale > 0)) return '';
    const parts: string[] = [];
    const { presented, objectShift } = presentation;
    if (presented && overlay.marks?.length && groups.length) {
      let index = 0;
      const marks = overlay.marks;
      for (let start = 0; start < marks.length && index < groups.length;) {
        const first = marks[start]!;
        if (first.group === 'waypoint') {
          start++;
          continue;
        }
        const firstGroup = first.group ?? '';
        let end = start + 1;
        while (end < marks.length && marks[end]!.owner === first.owner && (marks[end]!.group ?? '') === firstGroup)
          end++;
        const group = groups[index++]!;
        const at = first.anchor ? presented(first.owner, first.anchor) : null;
        const moveX = at && first.anchor ? at.x - first.anchor.x : 0,
          moveY = at && first.anchor ? at.y - first.anchor.y : 0;
        parts.push(
          `m:${group.x + Math.round((moveX - group.moveX) * scale)},${group.y + Math.round((moveY - group.moveY) * scale)}`,
        );
        start = end;
      }
    }
    if (presented && overlay.texts?.length) {
      for (const text of overlay.texts) {
        if (!text.owner || !text.anchor) continue;
        const at = presented(text.owner, text.anchor);
        if (at)
          parts.push(`t:${Math.round((at.x - text.anchor.x) * scale)},${Math.round((at.y - text.anchor.y) * scale)}`);
      }
    }
    if (objectShift && overlay.strokes.length) {
      const seenOwners = new Set<number>();
      for (const stroke of overlay.strokes) {
        if (!stroke.owner || seenOwners.has(stroke.owner)) continue;
        seenOwners.add(stroke.owner);
        const d = objectShift(stroke.owner);
        if (d) parts.push(`s:${stroke.owner}:${Math.round(d.dx * scale)},${Math.round(d.dy * scale)}`);
      }
    }
    return parts.join(';');
  };
  const draw = (overlay: GameCommandOverlay | null) => {
    const size = host.frameSize();
    if (disposed || !ctx || !size || !enabled || !overlay) {
      canvas.style.display = 'none';
      painted = false;
      motionKey = '';
      return;
    }
    if (freshDragBand) overlay = drag.present(overlay);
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
      art
        ? {
            art,
            cache: sprites,
            createCanvas,
            presented: presentation.presented,
            drawn: groups,
            markLight: presentation.markLight,
          }
        : null,
      {
        presented: presentation.presented,
        objectShift: presentation.objectShift,
        pointShift: presentation.pointShift,
        cursor: (frame) => assets.cursor(frame),
        ghostSprite: presentation.ghostSprite,
        glyphCache: glyphs,
        createCanvas,
      },
    );
    painted = !empty(overlay);
    motionKey = computeMotionKey(overlay);
    lastGhostRevision = presentation.ghostRevision ?? 0;
    lastMs = performance.now() - started;
    totalMs += lastMs;
    draws++;
  };
  const point = (event: PointerEvent) => {
    const tracked = host.pointerPosition?.();
    if (tracked) return tracked;
    const size = host.frameSize();
    const box = host.screen.getBoundingClientRect();
    return size && box.width > 0 && box.height > 0
      ? {
          x: ((event.clientX - box.left) * size.width) / box.width,
          y: ((event.clientY - box.top) * size.height) / box.height,
        }
      : null;
  };
  const down = (event: PointerEvent) => {
    if (
      !freshDragBand ||
      !enabled ||
      disposed ||
      event.pointerType !== 'mouse' ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    )
      return;
    const at = point(event);
    if (at) drag.begin(at);
  };
  const move = (event: PointerEvent) => {
    if (!freshDragBand || !enabled || disposed || event.pointerType !== 'mouse') return;
    if (!(event.buttons & 1)) return release();
    const at = point(event);
    // Draw synchronously after the existing game-input handler: feedback never waits for the next native journal
    // or for a costly HD scene submission. The game remains the only owner of selection and input dispatch.
    if (at && drag.move(at) && drawn) draw(drawn);
  };
  const release = () => {
    const changed = drag.end();
    if (changed && freshDragBand && enabled && !disposed && drawn) draw(drawn);
  };
  const up = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && (event.button === 0 || !(event.buttons & 1))) release();
  };
  host.screen.addEventListener('pointerdown', down);
  host.screen.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', release);
  window.addEventListener('blur', release);
  return {
    update(overlay) {
      const art = assets.marks?.() ?? null;
      // A mark without art would oscillate (the game draws it, the journal empties, the flag returns): give the
      // marks back to the game for the rest of the session.
      if (overlay?.marks?.length && art && !marksDrawable(overlay.marks, art)) marksBroken = true;
      if (!overlay) return draw(null);
      if (overlay.overflow && drawn) return draw(drawn);
      drawn = overlay;
      draw(overlay);
    },
    capabilities() {
      const art = assets.marks?.() ?? null;
      const marksReady = !!art && !marksBroken;
      const pips2Ready = marksReady && art!.shapes.length >= 3;
      const cursorReady = !!assets.cursor(0);
      const ghostReady =
        !!presentation.ghostSprite &&
        (!drawn?.buildingGhost?.length ||
          drawn.buildingGhost.every((g) => !!presentation.ghostSprite!(g.type, g.frame, g.colorIndex)));
      return {
        dragBand: true,
        placement: placementArtDrawable(assets.place?.() ?? null),
        lines: true,
        marks: marksReady,
        controlGroups: true,
        primaryLabel: true,
        veterancy: marksReady,
        unitPips: pips2Ready,
        mindControlLines: true,
        buildingGhost: ghostReady,
        planningLines: cursorReady,
        tacticalText: true,
      };
    },
    present(next) {
      presentation = typeof next === 'function' ? { presented: next } : (next ?? {});
      if (!enabled || disposed) return;
      const ghostArrived = !!drawn?.buildingGhost?.length && (presentation.ghostRevision ?? 0) !== lastGhostRevision;
      if (ghostArrived || (painted && computeMotionKey(drawn) !== motionKey)) draw(drawn);
    },
    setEnabled(on) {
      enabled = on;
      if (!on) drag.reset();
      draw(on ? drawn : null);
    },
    setFreshDragBand(on) {
      freshDragBand = on;
      drag.reset();
      draw(drawn);
    },
    stats() {
      return { draws, lastMs, totalMs, groups: groups.map((group) => ({ ...group })), scale };
    },
    dispose() {
      disposed = true;
      host.screen.removeEventListener('pointerdown', down);
      host.screen.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
      drag.reset();
      assets.dispose();
      canvas.remove();
      sprites.sprites.clear();
      glyphs.sprites.clear();
      drawn = null;
    },
  };
}
