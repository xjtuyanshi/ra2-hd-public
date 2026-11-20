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

export interface CommandOverlay {
  rectangles: { rect: CommandRect; clip: CommandRect; colour: number }[];
  placementCells: { frame: number; x: number; y: number; flags: number; clip: CommandRect }[];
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

/** Placement grid art (`_ui/place/place.json`): row spans `[x0, x1, y]` of every PLACE.SHP frame, canvas pixels. */
export interface PlaceArt {
  canvas: { width: number; height: number };
  frames: { polygon: [number, number][] }[];
}

/**
 * Cell colours as the game's frame shows them: the opaque fill of frame 0 (cell can take the building) and of every
 * other frame (blocked), measured on the original picture of the pinned YR 1.001 build (the draws are flat and
 * independent of the ground beneath). Palette indices 125 and 231 of the shape; the game's lit palette gives these.
 */
export const PLACEMENT_COLOURS = { free: 'rgb(120,192,63)', blocked: 'rgb(194,69,32)' } as const;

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
    if (!Array.isArray(rows)) return null;
    for (const row of rows as unknown[])
      if (!Array.isArray(row) || row.length !== 3 || !row.every((v) => Number.isInteger(v))) return null;
    frames.push({ polygon: spansToPolygon(rows as [number, number, number][]) });
  }
  return { canvas: { width, height }, frames };
}

/**
 * Draws the journalled placement cells. The game draws each cell twice per frame (before and after the world with
 * different depth flags); equal cells are drawn once. A cell whose frame has no art is skipped, so callers check
 * `placementCellsDrawable` before replacing the game's own drawing.
 */
export function placementCellsDrawable(overlay: CommandOverlay, art: PlaceArt | null): boolean {
  return !!art && overlay.placementCells.every((cell) => !!art.frames[cell.frame]?.polygon.length);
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
  for (const free of [true, false]) {
    const group = cells.filter((cell) => (cell.frame === 0) === free && art.frames[cell.frame]?.polygon.length);
    if (!group.length) continue;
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
    const colour = free ? PLACEMENT_COLOURS.free : PLACEMENT_COLOURS.blocked;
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
  for (const band of overlay.rectangles) drawBandRectangle(ctx, band.rect, band.clip, band.colour, scale);
  if (placeArt) drawPlacementCells(ctx, overlay.placementCells, placeArt, scale);
}
