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
}

/** RGB565 to 8-bit channels by bit replication, the expansion the frame renderer applies to native pixels. */
export function rgb565ToCss(value: number): string {
  const r = (value >> 11) & 31,
    g = (value >> 5) & 63,
    b = value & 31;
  return `rgb(${(r << 3) | (r >> 2)},${(g << 2) | (g >> 4)},${(b << 3) | (b >> 2)})`;
}

/**
 * The game's DrawRectEx outline: a one-frame-pixel border inside `rect` (inclusive of its last row and column). It is
 * drawn as four filled bars whose edges are snapped to device pixels, so the line keeps the game's colour and its
 * thickness scales with the view instead of being resampled.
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
  const left = px(rect.x),
    top = px(rect.y),
    right = px(rect.x + rect.width),
    bottom = px(rect.y + rect.height);
  const thick = Math.max(1, px(rect.x + 1) - left);
  ctx.save();
  ctx.beginPath();
  ctx.rect(px(clip.x), px(clip.y), px(clip.x + clip.width) - px(clip.x), px(clip.y + clip.height) - px(clip.y));
  ctx.clip();
  ctx.fillStyle = rgb565ToCss(colour);
  ctx.fillRect(left, top, right - left, thick);
  ctx.fillRect(left, bottom - thick, right - left, thick);
  ctx.fillRect(left, top + thick, thick, Math.max(0, bottom - top - 2 * thick));
  ctx.fillRect(right - thick, top + thick, thick, Math.max(0, bottom - top - 2 * thick));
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
 * The game's line work at device density. A line is one frame pixel wide through the centres of its end pixels and is
 * stroked anti-aliased at `scale` device pixels, extended half a pixel at both ends like the pixels it replaces; a
 * dashed line is stroked run by run with the game's own pattern and phase, so its animation is the game's. Filled
 * rectangles are snapped to device pixels. `rear` selects the strokes the game draws before (true) or after (false)
 * the world objects; undefined draws all.
 */
export function drawCommandStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly CommandStroke[],
  scale: number,
  rear?: boolean,
): void {
  if (!(scale > 0)) return;
  const px = (v: number) => Math.round(v * scale);
  const hidden = hiddenRearBoxEdges(strokes);
  for (const stroke of strokes) {
    if ((rear !== undefined && !!stroke.rear !== rear) || hidden.has(stroke)) continue;
    const colour = rgb565ToCss(stroke.colour);
    if (stroke.kind === 'fill') {
      const { rect } = stroke;
      if (rect.width < 1 || rect.height < 1) continue;
      ctx.fillStyle = colour;
      ctx.fillRect(px(rect.x), px(rect.y), px(rect.x + rect.width) - px(rect.x), px(rect.y + rect.height) - px(rect.y));
      continue;
    }
    const { from, to, clip, dash } = stroke;
    const count = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) + 1;
    const at = (i: number): [number, number] => {
      const t = count > 1 ? i / (count - 1) : 0;
      return [(from.x + (to.x - from.x) * t + 0.5) * scale, (from.y + (to.y - from.y) * t + 0.5) * scale];
    };
    ctx.save();
    if (clip) {
      ctx.beginPath();
      ctx.rect(px(clip.x), px(clip.y), px(clip.x + clip.width) - px(clip.x), px(clip.y + clip.height) - px(clip.y));
      ctx.clip();
    }
    ctx.strokeStyle = colour;
    ctx.fillStyle = colour;
    ctx.lineWidth = scale;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    if (count === 1) {
      ctx.rect(from.x * scale, from.y * scale, scale, scale);
      ctx.fill();
    } else {
      for (const [first, last] of dash ? dashRuns(from, to, dash) : [[0, count - 1] as [number, number]]) {
        const [x0, y0] = at(first - 0.5),
          [x1, y1] = at(last + 0.5);
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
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
): void {
  if (overlay.strokes) drawCommandStrokes(ctx, overlay.strokes, scale, true);
  if (placeArt) drawPlacementCells(ctx, overlay.placementCells, placeArt, scale);
  if (overlay.strokes) drawCommandStrokes(ctx, overlay.strokes, scale, false);
  for (const band of overlay.rectangles) drawBandRectangle(ctx, band.rect, band.clip, band.colour, scale);
}
