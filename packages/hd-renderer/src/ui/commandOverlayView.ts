import {
  MARK_FLAG_CENTRED,
  drawCommandMarks,
  scale2x,
  type CommandMark,
  type DrawnMarkGroup,
  type MarkArt,
  type MarkCanvas,
  type MarkSpriteCache,
} from './markView';
import { NUM_FONT, UI_FONT } from './sidebarView';

/**
 * Native-resolution drawing of the command overlays the game journals at its leaf draw calls (drag band, placement
 * grid, lines, control-group and primary-factory labels, rank chevrons, unit pips, waypoint badges and building
 * placement ghosts). Structural input only: this package never imports the application's game contracts. Coordinates
 * are frame pixels of the game's tactical surface; `scale` is device pixels per frame pixel and the context is in
 * device pixels.
 */
export interface CommandRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CommandPoint {
  x: number;
  y: number;
}

/** One line, outline rectangle or filled rectangle of the game's own line work (see `drawCommandStrokes`). */
export type CommandStroke = {
  source?: string;
  rear?: boolean;
  colour: number;
  owner?: number;
  anchor?: CommandPoint;
} & (
  | { kind: 'fill'; rect: CommandRect; clip?: CommandRect; alpha?: number }
  | { kind: 'rect'; rect: CommandRect; clip?: CommandRect }
  | {
      kind: 'line';
      from: CommandPoint;
      to: CommandPoint;
      clip?: CommandRect;
      dash?: { pattern: readonly boolean[]; offset: number };
    }
);

export interface CommandGlyph {
  x: number;
  y: number;
  width: number;
  height: number;
  rows: readonly number[];
}

export interface CommandTextLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CommandText {
  source?: string;
  owner?: number;
  anchor?: CommandPoint;
  text: string;
  colour: number;
  clip?: CommandRect;
  glyphs: readonly CommandGlyph[];
  lines?: readonly CommandTextLine[];
}

export interface CommandBuildingGhost {
  type: string;
  house: number;
  colorIndex: number;
  frame: number;
  x: number;
  y: number;
  flags: number;
  clip: CommandRect;
}

export interface CommandOverlay {
  rectangles: { rect: CommandRect; clip: CommandRect; colour: number }[];
  placementCells: { frame: number; x: number; y: number; flags: number; clip: CommandRect; pass?: 0 | 1 }[];
  strokes?: CommandStroke[];
  /** Small shape draws of battlefield marks (health bars, unit pips, veterancy, waypoint badges), see markView.ts. */
  marks?: CommandMark[];
  texts?: CommandText[];
  buildingGhost?: CommandBuildingGhost[];
}

/** What drawing the marks needs besides the overlay: art, the picture cache and where each object is presented. */
export interface CommandMarkDrawing {
  art: MarkArt;
  cache: MarkSpriteCache;
  createCanvas: (width: number, height: number) => MarkCanvas | null;
  presented?: ((owner: number, anchor: { x: number; y: number }) => { x: number; y: number } | null) | null;
  drawn?: DrawnMarkGroup[];
  markLight?: ((x: number, y: number) => number) | null;
}

export interface CursorBadgeFrame {
  bitmap: unknown;
  rect: CommandRect;
  scale?: number;
}

export interface BuildingGhostSprite {
  canvas: unknown;
  /** Offset from the SHP canvas centre (or top-left when uncentred) in engine pixels, and source crop dimensions. */
  offsetX: number;
  offsetY: number;
  canvasWidth: number;
  canvasHeight: number;
  width: number;
  height: number;
}

export interface GlyphSpriteCache {
  sprites: Map<string, MarkCanvas>;
}

export function createGlyphSpriteCache(): GlyphSpriteCache {
  return { sprites: new Map() };
}

export interface CommandExtraDrawing {
  presented?: ((owner: number, anchor: CommandPoint) => CommandPoint | null) | null;
  /** Frame-pixel shift `(presented - journalState)` of a mobile object by its native pointer `owner`. */
  objectShift?: ((owner: number) => { dx: number; dy: number } | null) | null;
  /** Frame-pixel shift of a mobile object whose journal-state pixel sits at `(x, y)` (victim end of a link/line). */
  pointShift?: ((x: number, y: number) => { dx: number; dy: number } | null) | null;
  cursor?: ((frame: number) => CursorBadgeFrame | null) | null;
  ghostSprite?: ((type: string, frame: number, colorIndex: number) => BuildingGhostSprite | null) | null;
  glyphCache?: GlyphSpriteCache;
  createCanvas?: (width: number, height: number) => MarkCanvas | null;
}

/** RGB565 to 8-bit channels by bit replication, the expansion the frame renderer applies to native pixels. */
export function rgb565ToCss(value: number): string {
  const r = (value >> 11) & 31,
    g = (value >> 5) & 63,
    b = value & 31;
  return `rgb(${(r << 3) | (r >> 2)},${(g << 2) | (g >> 4)},${(b << 3) | (b >> 2)})`;
}

/**
 * Device pixels of one frame pixel of line work: the view scale rounded to a whole number, at least one. Every line,
 * band and point of the overlay uses this one width, so strokes have the same weight wherever they fall on the
 * device grid. (A width of exactly `scale`, 2.5 in the default view, covers two or three device pixels depending on
 * the position, which made neighbouring lines look unequal.)
 */
export function strokeWidth(scale: number): number {
  return Math.max(1, Math.round(scale));
}

/**
 * Device position of the centre of frame pixel `v` for a stroke `width` device pixels wide: the centre of the whole
 * device pixels the stroke then covers. Axis-aligned strokes filled from `centre - width / 2` are therefore sharp, and
 * a diagonal stroke between two such centres meets them exactly.
 */
export function strokeCentre(v: number, scale: number, width: number): number {
  return Math.round((v + 0.5) * scale - width / 2) + width / 2;
}

/**
 * The game's DrawRectEx outline: a one-frame-pixel border inside `rect` (inclusive of its last row and column). It is
 * drawn as four filled bars on whole device pixels, all `strokeWidth` thick, so the line keeps the game's colour and
 * its weight is the same on every side and at every position.
 */
export function drawBandRectangle(
  ctx: CanvasRenderingContext2D,
  rect: CommandRect,
  clip: CommandRect | undefined,
  colour: number,
  scale: number,
): void {
  if (!(scale > 0) || rect.width < 1 || rect.height < 1) return;
  const px = (v: number) => Math.round(v * scale);
  const width = strokeWidth(scale),
    half = width / 2;
  // Outer edges from the centres of the first and last pixel rows and columns, like every other stroke.
  const left = strokeCentre(rect.x, scale, width) - half,
    top = strokeCentre(rect.y, scale, width) - half,
    right = Math.max(left + width, strokeCentre(rect.x + rect.width - 1, scale, width) + half),
    bottom = Math.max(top + width, strokeCentre(rect.y + rect.height - 1, scale, width) + half);
  if (clip) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(px(clip.x), px(clip.y), px(clip.x + clip.width) - px(clip.x), px(clip.y + clip.height) - px(clip.y));
    ctx.clip();
  }
  ctx.fillStyle = rgb565ToCss(colour);
  ctx.fillRect(left, top, right - left, width);
  ctx.fillRect(left, bottom - width, right - left, width);
  ctx.fillRect(left, top + width, width, Math.max(0, bottom - top - 2 * width));
  ctx.fillRect(right - width, top + width, width, Math.max(0, bottom - top - 2 * width));
  if (clip) ctx.restore();
}

/**
 * Runs of plotted pixels of the game's dashed line, as index ranges [first, last] along the major axis counted from
 * `from`. Mirrors the primitive: the ends are ordered by x; when they were swapped the offset first advances by
 * max(|dx|, |dy| + 1) and the pattern is then walked backwards, so the dashes keep marching from `from` to `to`.
 */
export function dashRuns(
  from: CommandPoint,
  to: CommandPoint,
  dash: { pattern: readonly boolean[]; offset: number },
): [number, number][] {
  const size = dash.pattern.length;
  const dx = Math.abs(to.x - from.x),
    dy = Math.abs(to.y - from.y);
  const count = Math.max(dx, dy) + 1;
  if (!size || !Number.isFinite(count) || count > 1 << 16) return [];
  const swapped = from.x > to.x;
  const start = swapped ? dash.offset + Math.max(dx, dy + 1) : dash.offset;
  const on = (i: number) => {
    // Pixel i counted from `from`; the game walks from the left end, backwards through the pattern when swapped.
    const index = swapped ? start - (count - 1 - i) : start + i;
    return dash.pattern[((index % size) + size) % size]!;
  };
  const runs: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    if (!on(i)) continue;
    const last = runs[runs.length - 1];
    if (last && last[1] === i - 1) last[1] = i;
    else runs.push([i, i]);
  }
  return runs;
}

/**
 * Selection-box edges that lie behind the selected building. The game draws the rear half of the box before the
 * building, so the building's picture covers the three edges that meet at the box's rear bottom corner (the hidden
 * edges of a solid box seen from above); this layer is drawn over the HD scene and leaves them out instead. The
 * corner is recognised from the game's own strokes: the lower end of a vertical rear edge where at least two more
 * rear edges end. The rear top corner has its vertical edge below it and is kept.
 */
export function hiddenRearBoxEdges(strokes: readonly CommandStroke[]): Set<CommandStroke> {
  const rear = strokes.filter(
    (stroke): stroke is Extract<CommandStroke, { kind: 'line' }> =>
      stroke.kind === 'line' && stroke.source === 'selection-box' && stroke.rear === true,
  );
  const hidden = new Set<CommandStroke>();
  const ends = (line: (typeof rear)[number], x: number, y: number) =>
    (line.from.x === x && line.from.y === y) || (line.to.x === x && line.to.y === y);
  for (const vertical of rear) {
    if (vertical.from.x !== vertical.to.x || vertical.from.y === vertical.to.y) continue;
    const x = vertical.from.x,
      y = Math.max(vertical.from.y, vertical.to.y);
    const meeting = rear.filter(
      (line) => line !== vertical && ends(line, x, y) && !(line.from.x === line.to.x && line.from.x === x),
    );
    if (meeting.length < 2) continue;
    for (const line of rear) if (ends(line, x, y)) hidden.add(line);
  }
  return hidden;
}

/**
 * The game's line work at device density, every stroke `strokeWidth` device pixels wide:
 * - A horizontal or vertical line is a filled bar on whole device pixels, covering its end pixels completely.
 * - Any other line is stroked anti-aliased between the snapped centres of its end pixels (`strokeCentre`) with round
 *   ends, so the edges that meet at a corner of a selection box close without a notch or a spur.
 * - A dashed line is stroked run by run with the game's own pattern and phase, so its animation is the game's; the
 *   runs keep square ends half a pixel beyond their end pixels, like the pixels they replace.
 * - A single pixel is a square of that width. A filled rectangle keeps one device size for one frame size, centred on
 *   its true centre.
 * `rear` selects the strokes the game draws before (true) or after (false) the world objects; undefined draws all.
 */
/**
 * Apply smooth HD presentation shifts to strokes attached to mobile objects:
 * - `control-group` boxes/outlines carry `owner` and `anchor`, moving by `presented(owner, anchor) - anchor`.
 * - `action-line` runs carry `owner`: the unit's origin square and `from` endpoint follow `objectShift(owner)`, and a
 *   moving target endpoint follows `pointShift(to)` when matched.
 * - `mind-control-line` runs (`[fill(src), fill(dst), seg_0 .. seg_{n-1}]`) follow `objectShift(owner)` at the
 *   controller end, `pointShift(dst)` at the victim end, and blend linearly across the wave segments.
 */
function shiftStrokesForPresentation(
  strokes: readonly CommandStroke[],
  extras?: CommandExtraDrawing | null,
): readonly CommandStroke[] {
  if (!extras?.presented && !extras?.objectShift && !extras?.pointShift) return strokes;
  const out = strokes.slice();
  const ZERO = { dx: 0, dy: 0 };
  for (let i = 0; i < out.length;) {
    const first = out[i]!;
    if (first.anchor && first.owner && extras.presented) {
      const at = extras.presented(first.owner, first.anchor);
      if (at) {
        const dx = at.x - first.anchor.x,
          dy = at.y - first.anchor.y;
        if (dx !== 0 || dy !== 0) {
          if (first.kind === 'fill' || first.kind === 'rect')
            out[i] = { ...first, rect: { ...first.rect, x: first.rect.x + dx, y: first.rect.y + dy } };
          else
            out[i] = {
              ...first,
              from: { x: first.from.x + dx, y: first.from.y + dy },
              to: { x: first.to.x + dx, y: first.to.y + dy },
            };
        }
      }
      i++;
      continue;
    }
    if (first.source === 'action-line' && first.owner) {
      let end = i + 1;
      while (end < out.length && out[end]!.source === 'action-line' && out[end]!.owner === first.owner) end++;
      const firstLine = out.slice(i, end).find((s): s is Extract<CommandStroke, { kind: 'line' }> => s.kind === 'line');
      if (firstLine) {
        const dSrc = extras.objectShift?.(first.owner) ?? ZERO;
        const dDst = extras.pointShift?.(firstLine.to.x, firstLine.to.y) ?? ZERO;
        if (dSrc.dx || dSrc.dy || dDst.dx || dDst.dy) {
          for (let k = i; k < end; k++) {
            const s = out[k]!;
            if (s.kind === 'line') {
              const nearSrc = Math.abs(s.from.x - firstLine.from.x) <= 3 && Math.abs(s.from.y - firstLine.from.y) <= 3;
              const nearDst = Math.abs(s.to.x - firstLine.to.x) <= 3 && Math.abs(s.to.y - firstLine.to.y) <= 3;
              out[k] = {
                ...s,
                from: nearSrc ? { x: s.from.x + dSrc.dx, y: s.from.y + dSrc.dy } : s.from,
                to: nearDst ? { x: s.to.x + dDst.dx, y: s.to.y + dDst.dy } : s.to,
              };
            } else if (s.kind === 'fill' || s.kind === 'rect') {
              const cx = s.rect.x + s.rect.width / 2,
                cy = s.rect.y + s.rect.height / 2;
              if (Math.abs(cx - firstLine.from.x) <= 4 && Math.abs(cy - firstLine.from.y) <= 4)
                out[k] = { ...s, rect: { ...s.rect, x: s.rect.x + dSrc.dx, y: s.rect.y + dSrc.dy } };
              else if (Math.abs(cx - firstLine.to.x) <= 4 && Math.abs(cy - firstLine.to.y) <= 4)
                out[k] = { ...s, rect: { ...s.rect, x: s.rect.x + dDst.dx, y: s.rect.y + dDst.dy } };
            }
          }
        }
      }
      i = end;
      continue;
    }
    if (first.source === 'mind-control-line' && first.owner) {
      let end = i + 1;
      while (end < out.length && out[end]!.source === 'mind-control-line' && out[end]!.owner === first.owner) {
        // A second link of the same controller starts with another pair of 3x3 endpoint fills after line segments.
        if (out[end]!.kind === 'fill' && out[end - 1]!.kind === 'line') break;
        end++;
      }
      const lineIndices: number[] = [];
      for (let k = i; k < end; k++) if (out[k]!.kind === 'line') lineIndices.push(k);
      if (lineIndices.length) {
        const firstSeg = out[lineIndices[0]!] as Extract<CommandStroke, { kind: 'line' }>;
        const lastSeg = out[lineIndices[lineIndices.length - 1]!] as Extract<CommandStroke, { kind: 'line' }>;
        const dSrc = extras.objectShift?.(first.owner) ?? ZERO;
        const dDst = extras.pointShift?.(lastSeg.to.x, lastSeg.to.y) ?? ZERO;
        if (dSrc.dx || dSrc.dy || dDst.dx || dDst.dy) {
          const n = lineIndices.length;
          lineIndices.forEach((idx, step) => {
            const seg = out[idx] as Extract<CommandStroke, { kind: 'line' }>;
            const t0 = step / n,
              t1 = (step + 1) / n;
            out[idx] = {
              ...seg,
              from: {
                x: seg.from.x + dSrc.dx * (1 - t0) + dDst.dx * t0,
                y: seg.from.y + dSrc.dy * (1 - t0) + dDst.dy * t0,
              },
              to: {
                x: seg.to.x + dSrc.dx * (1 - t1) + dDst.dx * t1,
                y: seg.to.y + dSrc.dy * (1 - t1) + dDst.dy * t1,
              },
            };
          });
          for (let k = i; k < end; k++) {
            const s = out[k]!;
            if (s.kind !== 'fill') continue;
            const cx = s.rect.x + s.rect.width / 2,
              cy = s.rect.y + s.rect.height / 2;
            if (Math.abs(cx - firstSeg.from.x) <= 4 && Math.abs(cy - firstSeg.from.y) <= 4)
              out[k] = { ...s, rect: { ...s.rect, x: s.rect.x + dSrc.dx, y: s.rect.y + dSrc.dy } };
            else if (Math.abs(cx - lastSeg.to.x) <= 4 && Math.abs(cy - lastSeg.to.y) <= 4)
              out[k] = { ...s, rect: { ...s.rect, x: s.rect.x + dDst.dx, y: s.rect.y + dDst.dy } };
          }
        }
      }
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

export function drawCommandStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly CommandStroke[],
  scale: number,
  rear?: boolean,
  extras?: CommandExtraDrawing | null,
): void {
  if (!(scale > 0)) return;
  const px = (v: number) => Math.round(v * scale);
  const width = strokeWidth(scale),
    half = width / 2;
  const centre = (v: number) => strokeCentre(v, scale, width);
  const shifted = shiftStrokesForPresentation(strokes, extras);
  const hidden = hiddenRearBoxEdges(shifted);
  for (const stroke of shifted) {
    if ((rear !== undefined && !!stroke.rear !== rear) || hidden.has(stroke)) continue;
    const colour = rgb565ToCss(stroke.colour);
    if (stroke.kind === 'rect') {
      drawBandRectangle(ctx, stroke.rect, stroke.clip, stroke.colour, scale);
      continue;
    }
    if (stroke.kind === 'fill') {
      const { rect, clip, alpha } = stroke;
      if (rect.width < 1 || rect.height < 1) continue;
      const saved = !!clip || (alpha !== undefined && alpha < 1);
      if (saved) ctx.save();
      if (clip) {
        ctx.beginPath();
        ctx.rect(px(clip.x), px(clip.y), px(clip.x + clip.width) - px(clip.x), px(clip.y + clip.height) - px(clip.y));
        ctx.clip();
      }
      if (alpha !== undefined && alpha < 1) ctx.globalAlpha = Math.max(0, alpha);
      const w = Math.max(1, px(rect.width)),
        h = Math.max(1, px(rect.height));
      ctx.fillStyle = colour;
      ctx.fillRect(
        Math.round((rect.x + rect.width / 2) * scale - w / 2),
        Math.round((rect.y + rect.height / 2) * scale - h / 2),
        w,
        h,
      );
      if (saved) ctx.restore();
      continue;
    }
    const { from, to, clip, dash } = stroke;
    const dx = to.x - from.x,
      dy = to.y - from.y;
    const count = Math.max(Math.abs(dx), Math.abs(dy)) + 1;
    if (!Number.isFinite(count) || count > 1 << 16) continue;
    ctx.save();
    if (clip) {
      ctx.beginPath();
      ctx.rect(px(clip.x), px(clip.y), px(clip.x + clip.width) - px(clip.x), px(clip.y + clip.height) - px(clip.y));
      ctx.clip();
    }
    ctx.strokeStyle = colour;
    ctx.fillStyle = colour;
    ctx.lineWidth = width;
    const runs = dash ? dashRuns(from, to, dash) : [[0, count - 1] as [number, number]];
    if (count === 1) {
      ctx.fillRect(centre(from.x) - half, centre(from.y) - half, width, width);
    } else if (dx === 0 || dy === 0) {
      // Pixel i of the line, counted from `from`, as whole device pixels: [start(i), start(i + 1)) along the line.
      const along = dx === 0 ? from.y : from.x,
        step = dx === 0 ? Math.sign(dy) : Math.sign(dx);
      const edge = (i: number) => px(step < 0 ? along - i + 1 : along + i);
      const across = centre(dx === 0 ? from.x : from.y) - half;
      for (const [first, last] of runs) {
        const a = edge(first),
          b = edge(last + 1);
        const start = Math.min(a, b),
          length = Math.max(1, Math.abs(b - a));
        if (dx === 0) ctx.fillRect(across, start, width, length);
        else ctx.fillRect(start, across, length, width);
      }
    } else {
      // Device position of pixel i's centre: the snapped end centres, evenly divided, so the line is straight.
      const x0 = centre(from.x),
        y0 = centre(from.y),
        x1 = centre(to.x),
        y1 = centre(to.y);
      const at = (i: number): [number, number] => {
        const t = i / (count - 1);
        return [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
      };
      ctx.lineCap = dash ? 'butt' : 'round';
      ctx.beginPath();
      for (const [first, last] of runs) {
        const [ax, ay] = dash ? at(first - 0.5) : at(first),
          [bx, by] = dash ? at(last + 0.5) : at(last);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}

/** Placement grid art (`_ui/place/place.json`): row spans `[x0, x1, y]` of every PLACE.SHP frame, canvas pixels. */
export interface PlaceArt {
  canvas: { width: number; height: number };
  /** `colour` is the frame's flat colour as the game's 16-bit surface shows it; a frame without one is not drawn. */
  frames: { polygon: [number, number][]; colour: string | null }[];
}

/** `#rrggbb` as the game's RGB565 surface shows it (channel bits dropped, then expanded by bit replication). */
export function hexToFrameColour(hex: string): string | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return null;
  const [r, g, b] = match.slice(1).map((channel) => Number.parseInt(channel, 16)) as [number, number, number];
  return rgb565ToCss(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3));
}

function simplify(points: [number, number][], tolerance: number): [number, number][] {
  if (points.length < 3) return points;
  const [ax, ay] = points[0]!,
    [bx, by] = points[points.length - 1]!;
  const length = Math.hypot(bx - ax, by - ay) || 1;
  let far = -1,
    farDistance = tolerance;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i]!;
    const distance = Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / length;
    if (distance > farDistance) {
      far = i;
      farDistance = distance;
    }
  }
  if (far < 0) return [points[0]!, points[points.length - 1]!];
  return [...simplify(points.slice(0, far + 1), tolerance).slice(0, -1), ...simplify(points.slice(far), tolerance)];
}

/**
 * Outline of a shape's row spans as one polygon through the row-centre edge points, so each row keeps the area the
 * game's raster gave it while the 2:1 staircase becomes a straight edge. Empty input gives no polygon.
 */
export function spansToPolygon(rows: readonly (readonly [number, number, number])[]): [number, number][] {
  if (!rows.length) return [];
  const ordered = [...rows].sort((a, b) => a[2] - b[2]);
  const first = ordered[0]!,
    last = ordered[ordered.length - 1]!;
  const left: [number, number][] = [[first[0], first[2]]],
    right: [number, number][] = [[first[1], first[2]]];
  for (const [x0, x1, y] of ordered) {
    left.push([x0, y + 0.5]);
    right.push([x1, y + 0.5]);
  }
  left.push([last[0], last[2] + 1]);
  right.push([last[1], last[2] + 1]);
  const cleaned = (chain: [number, number][]) => simplify(chain, 0.45);
  return [...cleaned(left), ...cleaned(right).reverse()];
}

/** Parse place.json; null for anything malformed so the game's own grid stays. */
export function parsePlaceArt(value: unknown): PlaceArt | null {
  if (!value || typeof value !== 'object') return null;
  const manifest = value as { version?: unknown; canvas?: { width?: unknown; height?: unknown }; frames?: unknown };
  const { width, height } = manifest.canvas ?? {};
  if (
    manifest.version !== 1 ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    !Array.isArray(manifest.frames) ||
    manifest.frames.length < 3 ||
    manifest.frames.length > 256
  )
    return null;
  const frames: PlaceArt['frames'] = [];
  for (const entry of manifest.frames as unknown[]) {
    const rows = (entry as { rows?: unknown } | null)?.rows;
    const colour = (entry as { colour?: unknown } | null)?.colour;
    if (!Array.isArray(rows)) return null;
    for (const row of rows as unknown[])
      if (!Array.isArray(row) || row.length !== 3 || !row.every((v) => Number.isInteger(v))) return null;
    frames.push({
      polygon: spansToPolygon(rows as [number, number, number][]),
      colour: typeof colour === 'string' ? hexToFrameColour(colour) : null,
    });
  }
  return { canvas: { width, height }, frames };
}

/**
 * Draws the journalled placement cells. The game draws each cell twice per frame, before and after the world objects,
 * both with the plain opaque blitter, so the grid ends up over everything: equal cells are drawn once, on top. A cell
 * whose frame has no outline or no colour is skipped, so callers check `placementArtDrawable` /
 * `placementCellsDrawable` before replacing the game's own drawing.
 */
export function placementCellsDrawable(overlay: CommandOverlay, art: PlaceArt | null): boolean {
  return (
    !!art &&
    overlay.placementCells.every((cell) => !!art.frames[cell.frame]?.polygon.length && !!art.frames[cell.frame]!.colour)
  );
}

/** Whether every frame that has an outline also has its colour (art written before colours existed has none). */
export function placementArtDrawable(art: PlaceArt | null): boolean {
  return (
    !!art &&
    art.frames.some((frame) => frame.polygon.length) &&
    art.frames.every((f) => !f.polygon.length || !!f.colour)
  );
}

export function drawPlacementCells(
  ctx: CanvasRenderingContext2D,
  cells: CommandOverlay['placementCells'],
  art: PlaceArt,
  scale: number,
): void {
  if (!(scale > 0)) return;
  const done = new Set<string>();
  const originX = art.canvas.width >> 1,
    originY = art.canvas.height >> 1;
  // One path per colour: adjacent cells of one colour merge into one fill, so anti-aliasing leaves no seam between
  // them; a hairline stroke in the same colour closes the seam between a free and a blocked cell.
  const drawable = cells.filter((cell) => art.frames[cell.frame]?.polygon.length && art.frames[cell.frame]!.colour);
  for (const colour of new Set(drawable.map((cell) => art.frames[cell.frame]!.colour!))) {
    const group = drawable.filter((cell) => art.frames[cell.frame]!.colour === colour);
    const clip = group[0]!.clip;
    ctx.save();
    const x0 = Math.round(clip.x * scale),
      y0 = Math.round(clip.y * scale);
    ctx.beginPath();
    ctx.rect(x0, y0, Math.round((clip.x + clip.width) * scale) - x0, Math.round((clip.y + clip.height) * scale) - y0);
    ctx.clip();
    ctx.beginPath();
    for (const cell of group) {
      const key = `${cell.frame},${cell.x},${cell.y}`;
      if (done.has(key)) continue;
      done.add(key);
      art.frames[cell.frame]!.polygon.forEach(([x, y], i) => {
        const px = (cell.x - originX + x) * scale,
          py = (cell.y - originY + y) * scale;
        if (i) ctx.lineTo(px, py);
        else ctx.moveTo(px, py);
      });
      ctx.closePath();
    }
    ctx.fillStyle = colour;
    ctx.strokeStyle = colour;
    ctx.lineWidth = Math.max(1, 0.4 * scale);
    ctx.lineJoin = 'round';
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

const GLYPH_SMOOTH_STEPS = 3;
const GLYPH_CACHE_LIMIT = 512;

function rgb565ToRgba32(value: number): number {
  const r5 = (value >> 11) & 31,
    g6 = (value >> 5) & 63,
    b5 = value & 31;
  const r = (r5 << 3) | (r5 >> 2),
    g = (g6 << 2) | (g6 >> 4),
    b = (b5 << 3) | (b5 >> 2);
  return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/** Tactical HUD text sources rendered as device-resolution vector text consistent with the HD sidebar. */
export const VECTOR_TEXT_SOURCES: ReadonlySet<string> = new Set(['timer', 'message', 'tactical-text', 'beacon']);

function resolveTextLines(entry: CommandText): readonly CommandTextLine[] {
  if (entry.lines?.length) return entry.lines;
  if (!entry.glyphs.length || !entry.text.length) return [];
  const rawLines = entry.text.split(/\r\n|\r|\n/).filter((s) => s.length > 0);
  const groups: CommandGlyph[][] = [];
  for (const glyph of entry.glyphs) {
    const prev = groups.at(-1);
    if (prev && prev[0]!.y === glyph.y) prev.push(glyph);
    else groups.push([glyph]);
  }
  return groups.map((group, idx) => {
    const first = group[0]!,
      last = group[group.length - 1]!;
    return {
      text: rawLines[idx] ?? (idx === 0 ? entry.text : ''),
      x: first.x,
      y: first.y,
      width: Math.max(1, last.x + last.width - first.x),
      height: first.height,
    };
  });
}

function drawVectorCommandText(
  ctx: CanvasRenderingContext2D,
  entry: CommandText,
  moveX: number,
  moveY: number,
  scale: number,
): void {
  const lines = resolveTextLines(entry);
  if (!lines.length) return;
  const px = (v: number) => Math.round(v * scale);
  const fillCss = rgb565ToCss(entry.colour);
  ctx.save();
  if (entry.clip) {
    ctx.beginPath();
    ctx.rect(
      px(entry.clip.x),
      px(entry.clip.y),
      px(entry.clip.x + entry.clip.width) - px(entry.clip.x),
      px(entry.clip.y + entry.clip.height) - px(entry.clip.y),
    );
    ctx.clip();
  }
  ctx.fillStyle = fillCss;
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,0.85)';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = Math.max(1, Math.round(scale * 0.35));
  ctx.shadowOffsetY = Math.max(1, Math.round(scale * 0.35));

  for (const line of lines) {
    if (!line.text || line.text.trim().length === 0 || line.height < 1) continue;
    const numeric = /^[0-9:.\-+% /]+$/.test(line.text);
    const fontPx = Math.max(9, Math.round(Math.max(1, line.height - 1) * scale));
    ctx.font = `${numeric ? 700 : 600} ${fontPx}px ${numeric ? NUM_FONT : UI_FONT}`;
    const left = line.x + moveX;
    const width = Math.max(1, line.width);
    const cy = Math.round((line.y + moveY + line.height * 0.52) * scale);
    const extraPad = entry.source === 'message' ? Math.round(3 * scale) : Math.round(scale);
    const maxWidth = Math.max(1, Math.round(width * scale) + extraPad);
    if (entry.source === 'timer') {
      ctx.textAlign = 'right';
      ctx.fillText(line.text, Math.round((left + width) * scale), cy, maxWidth);
    } else if (entry.source === 'tactical-text' && left > 40) {
      ctx.textAlign = 'center';
      ctx.fillText(line.text, Math.round((left + width * 0.5) * scale), cy, maxWidth);
    } else {
      ctx.textAlign = 'left';
      ctx.fillText(line.text, Math.round(left * scale), cy, maxWidth);
    }
  }
  ctx.restore();
}

/**
 * Draws journalled BitFont strings:
 * - Tactical HUD text (`timer`, `message`, `tactical-text`, `beacon`) renders as device-resolution vector text using
 *   `UI_FONT` / `NUM_FONT` with the engine's own localized strings, colours, positions and timing.
 * - Battlefield object marks (`control-group` digits, `primary-label` `主要` / `Primary`, `waypoint-line` numbers)
 *   use the game's 1-bit glyph bitmaps enlarged with Scale2x and resampled to whole device pixels.
 */
export function drawCommandTexts(
  ctx: CanvasRenderingContext2D,
  texts: readonly CommandText[],
  scale: number,
  extras?: CommandExtraDrawing | null,
): void {
  if (!(scale > 0) || !texts.length) return;
  const px = (v: number) => Math.round(v * scale);
  const createCanvas = extras?.createCanvas;
  const cache = extras?.glyphCache;
  for (const entry of texts) {
    const at = entry.anchor && entry.owner && extras?.presented ? extras.presented(entry.owner, entry.anchor) : null;
    const moveX = at && entry.anchor ? at.x - entry.anchor.x : 0,
      moveY = at && entry.anchor ? at.y - entry.anchor.y : 0;
    if (entry.source && VECTOR_TEXT_SOURCES.has(entry.source)) {
      drawVectorCommandText(ctx, entry, moveX, moveY, scale);
      continue;
    }
    if (!entry.glyphs.length) continue;
    if (entry.clip) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(
        px(entry.clip.x),
        px(entry.clip.y),
        px(entry.clip.x + entry.clip.width) - px(entry.clip.x),
        px(entry.clip.y + entry.clip.height) - px(entry.clip.y),
      );
      ctx.clip();
    }
    const rgba = rgb565ToRgba32(entry.colour);
    const fillCss = rgb565ToCss(entry.colour);
    for (const glyph of entry.glyphs) {
      if (glyph.width < 1 || glyph.height < 1) continue;
      const dstX = Math.round((glyph.x + moveX) * scale),
        dstY = Math.round((glyph.y + moveY) * scale),
        dstW = Math.max(1, Math.round(glyph.width * scale)),
        dstH = Math.max(1, Math.round(glyph.height * scale));
      let sprite: MarkCanvas | undefined;
      if (createCanvas) {
        const key = `${entry.colour}:${glyph.width}x${glyph.height}:${glyph.rows.join(',')}`;
        sprite = cache?.sprites.get(key);
        if (!sprite) {
          let pixels = new Uint32Array(glyph.width * glyph.height);
          for (let ry = 0; ry < glyph.height; ry++) {
            const mask = glyph.rows[ry] ?? 0;
            for (let rx = 0; rx < glyph.width; rx++) if (mask & (1 << rx)) pixels[ry * glyph.width + rx] = rgba;
          }
          let w = glyph.width,
            h = glyph.height;
          for (let step = 0; step < GLYPH_SMOOTH_STEPS; step++) {
            pixels = scale2x(pixels, w, h);
            w *= 2;
            h *= 2;
          }
          const built = createCanvas(w, h);
          const builtCtx = built?.getContext('2d');
          if (built && builtCtx) {
            const image = builtCtx.createImageData(w, h);
            new Uint32Array(image.data.buffer, image.data.byteOffset, w * h).set(pixels);
            builtCtx.putImageData(image as never, 0, 0);
            sprite = built;
            if (cache) {
              if (cache.sprites.size >= GLYPH_CACHE_LIMIT) cache.sprites.clear();
              cache.sprites.set(key, built);
            }
          }
        }
      }
      if (sprite) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(sprite as never, dstX, dstY, dstW, dstH);
      } else {
        // Fallback when no offscreen canvas factory is supplied (e.g. proxy unit tests): exact glyph pixels.
        ctx.fillStyle = fillCss;
        for (let ry = 0; ry < glyph.height; ry++) {
          const mask = glyph.rows[ry] ?? 0;
          if (!mask) continue;
          const y0 = Math.round((glyph.y + moveY + ry) * scale),
            y1 = Math.max(y0 + 1, Math.round((glyph.y + moveY + ry + 1) * scale));
          for (let rx = 0; rx < glyph.width; rx++) {
            if (!(mask & (1 << rx))) continue;
            const x0 = Math.round((glyph.x + moveX + rx) * scale),
              x1 = Math.max(x0 + 1, Math.round((glyph.x + moveX + rx + 1) * scale));
            ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
          }
        }
      }
    }
    if (entry.clip) ctx.restore();
  }
}

/** Draws Hold-Z planning, Guard, Area-Guard and Attack-Move action badges (`MOUSE.SHA` frames) at device density. */
export function drawCommandWaypointBadges(
  ctx: CanvasRenderingContext2D,
  marks: readonly CommandMark[],
  scale: number,
  cursor: (frame: number) => CursorBadgeFrame | null,
): void {
  if (!(scale > 0)) return;
  const seen = new Set<string>();
  for (const mark of marks) {
    if (mark.group !== 'waypoint') continue;
    const badge = cursor(mark.frame);
    if (!badge) continue;
    const atlasScale = badge.scale ?? 1;
    const frameW = badge.rect.width / atlasScale,
      frameH = badge.rect.height / atlasScale;
    const centred = (mark.flags & MARK_FLAG_CENTRED) !== 0;
    const left = mark.x - (centred ? frameW >> 1 : 0),
      top = mark.y - (centred ? frameH >> 1 : 0);
    const dedup = `${mark.frame}:${left}:${top}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      badge.bitmap as CanvasImageSource,
      badge.rect.x,
      badge.rect.y,
      badge.rect.width,
      badge.rect.height,
      Math.round(left * scale),
      Math.round(top * scale),
      Math.max(1, Math.round(frameW * scale)),
      Math.max(1, Math.round(frameH * scale)),
    );
  }
}

function ghostAlpha(flags: number): number {
  const trans = flags & 0x6;
  if (trans === 0x6) return 0.25;
  if (trans === 0x4) return 0.5;
  if (trans === 0x2) return 0.75;
  return 1;
}

/**
 * Draws the journalled building placement ghost slices (`BuildingClass::DrawPlacement` 0x43D030). In `CC_Draw_Shape`,
 * `position` is relative to `(clip.x, clip.y)`, so both the top and bottom Z-clipped halves anchor the building's
 * sprite at `(clip.x + ghost.x, clip.y + ghost.y)` without any seam or double blend.
 */
export function drawCommandBuildingGhost(
  ctx: CanvasRenderingContext2D,
  ghosts: readonly CommandBuildingGhost[],
  scale: number,
  resolveSprite: (type: string, frame: number, colorIndex: number) => BuildingGhostSprite | null,
): void {
  if (!(scale > 0) || !ghosts.length) return;
  const px = (v: number) => Math.round(v * scale);
  for (const ghost of ghosts) {
    if (ghost.clip.width < 1 || ghost.clip.height < 1) continue;
    const sprite = resolveSprite(ghost.type, ghost.frame, ghost.colorIndex);
    if (!sprite?.canvas || sprite.width < 1 || sprite.height < 1) continue;
    const centred = (ghost.flags & MARK_FLAG_CENTRED) !== 0;
    const screenX = ghost.clip.x + ghost.x + sprite.offsetX + (centred ? 0 : sprite.canvasWidth >> 1);
    const screenY = ghost.clip.y + ghost.y + sprite.offsetY + (centred ? 0 : sprite.canvasHeight >> 1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(
      px(ghost.clip.x),
      px(ghost.clip.y),
      px(ghost.clip.x + ghost.clip.width) - px(ghost.clip.x),
      px(ghost.clip.y + ghost.clip.height) - px(ghost.clip.y),
    );
    ctx.clip();
    ctx.globalAlpha *= ghostAlpha(ghost.flags);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      sprite.canvas as CanvasImageSource,
      Math.round(screenX * scale),
      Math.round(screenY * scale),
      Math.max(1, Math.round(sprite.width * scale)),
      Math.max(1, Math.round(sprite.height * scale)),
    );
    ctx.restore();
  }
}

export function drawCommandOverlay(
  ctx: CanvasRenderingContext2D,
  overlay: CommandOverlay,
  scale: number,
  placeArt: PlaceArt | null = null,
  marks: CommandMarkDrawing | null = null,
  extras: CommandExtraDrawing | null = null,
): void {
  if (overlay.strokes) drawCommandStrokes(ctx, overlay.strokes, scale, true, extras);
  if (overlay.buildingGhost?.length && extras?.ghostSprite)
    drawCommandBuildingGhost(ctx, overlay.buildingGhost, scale, extras.ghostSprite);
  if (placeArt) drawPlacementCells(ctx, overlay.placementCells, placeArt, scale);
  if (overlay.strokes) drawCommandStrokes(ctx, overlay.strokes, scale, false, extras);
  // The game draws health bars, pips and chevrons with each object's extras, after the world and before the drag band.
  if (marks && overlay.marks?.length)
    drawCommandMarks(
      ctx as never,
      overlay.marks,
      marks.art,
      scale,
      marks.cache,
      marks.createCanvas,
      marks.presented ?? extras?.presented,
      marks.drawn,
      marks.markLight,
    );
  if (overlay.marks?.length && extras?.cursor) drawCommandWaypointBadges(ctx, overlay.marks, scale, extras.cursor);
  if (overlay.texts?.length) drawCommandTexts(ctx, overlay.texts, scale, extras);
  for (const band of overlay.rectangles) drawBandRectangle(ctx, band.rect, band.clip, band.colour, scale);
}
