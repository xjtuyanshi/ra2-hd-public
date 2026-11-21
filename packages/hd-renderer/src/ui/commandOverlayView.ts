import {
  drawCommandMarks,
  type CommandMark,
  type DrawnMarkGroup,
  type MarkArt,
  type MarkCanvas,
  type MarkSpriteCache,
} from './markView';

/**
 * Native-resolution drawing of the command overlays the game journals at its leaf draw calls (drag band, placement
 * grid). Structural input only: this package never imports the application's game contracts. Coordinates are frame
 * pixels of the game's tactical surface; `scale` is device pixels per frame pixel and the context is in device pixels.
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

/** One line or filled rectangle of the game's own line work (see `drawCommandStrokes`). */
export type CommandStroke = { source?: string; rear?: boolean; colour: number } & (
  | { kind: 'fill'; rect: CommandRect }
  | {
      kind: 'line';
      from: CommandPoint;
      to: CommandPoint;
      clip?: CommandRect;
      dash?: { pattern: readonly boolean[]; offset: number };
    }
);

export interface CommandOverlay {
  rectangles: { rect: CommandRect; clip: CommandRect; colour: number }[];
  placementCells: { frame: number; x: number; y: number; flags: number; clip: CommandRect; pass?: 0 | 1 }[];
  strokes?: CommandStroke[];
  /** Small shape draws of battlefield marks (health bars), see markView.ts. */
  marks?: CommandMark[];
}

/** What drawing the marks needs besides the overlay: art, the picture cache and where each object is presented. */
export interface CommandMarkDrawing {
  art: MarkArt;
  cache: MarkSpriteCache;
  createCanvas: (width: number, height: number) => MarkCanvas | null;
  presented?: ((owner: number, anchor: { x: number; y: number }) => { x: number; y: number } | null) | null;
  drawn?: DrawnMarkGroup[];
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
  clip: CommandRect,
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
  ctx.save();
  ctx.beginPath();
  ctx.rect(px(clip.x), px(clip.y), px(clip.x + clip.width) - px(clip.x), px(clip.y + clip.height) - px(clip.y));
  ctx.clip();
  ctx.fillStyle = rgb565ToCss(colour);
  ctx.fillRect(left, top, right - left, width);
  ctx.fillRect(left, bottom - width, right - left, width);
  ctx.fillRect(left, top + width, width, Math.max(0, bottom - top - 2 * width));
  ctx.fillRect(right - width, top + width, width, Math.max(0, bottom - top - 2 * width));
  ctx.restore();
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
export function drawCommandStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly CommandStroke[],
  scale: number,
  rear?: boolean,
): void {
  if (!(scale > 0)) return;
  const px = (v: number) => Math.round(v * scale);
  const width = strokeWidth(scale),
    half = width / 2;
  const centre = (v: number) => strokeCentre(v, scale, width);
  const hidden = hiddenRearBoxEdges(strokes);
  for (const stroke of strokes) {
    if ((rear !== undefined && !!stroke.rear !== rear) || hidden.has(stroke)) continue;
    const colour = rgb565ToCss(stroke.colour);
    if (stroke.kind === 'fill') {
      const { rect } = stroke;
      if (rect.width < 1 || rect.height < 1) continue;
      const w = Math.max(1, px(rect.width)),
        h = Math.max(1, px(rect.height));
      ctx.fillStyle = colour;
      ctx.fillRect(
        Math.round((rect.x + rect.width / 2) * scale - w / 2),
        Math.round((rect.y + rect.height / 2) * scale - h / 2),
        w,
        h,
      );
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

export function drawCommandOverlay(
  ctx: CanvasRenderingContext2D,
  overlay: CommandOverlay,
  scale: number,
  placeArt: PlaceArt | null = null,
  marks: CommandMarkDrawing | null = null,
): void {
  if (overlay.strokes) drawCommandStrokes(ctx, overlay.strokes, scale, true);
  if (placeArt) drawPlacementCells(ctx, overlay.placementCells, placeArt, scale);
  if (overlay.strokes) drawCommandStrokes(ctx, overlay.strokes, scale, false);
  // The game draws health bars with each object's extras, after the world and before the drag band.
  if (marks && overlay.marks?.length)
    drawCommandMarks(
      ctx as never,
      overlay.marks,
      marks.art,
      scale,
      marks.cache,
      marks.createCanvas,
      marks.presented,
      marks.drawn,
    );
  for (const band of overlay.rectangles) drawBandRectangle(ctx, band.rect, band.clip, band.colour, scale);
}
