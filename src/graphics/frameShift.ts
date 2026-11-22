/**
 * Moves the marks of individual objects in a keyed overlay picture (generic, no game data).
 *
 * A keyed overlay picture carries marks the game drew around each object (brackets, bars, pips) at the position the
 * object had when that picture was drawn. When another layer presents the same objects at other positions (an
 * interpolated view that is ahead of or behind that picture), the marks no longer sit on their objects. Each region
 * names an object's anchor in picture pixels, a box around the anchor that holds that object's marks, and the
 * displacement from the picture's position of the object to the presented one.
 *
 * Every non-key pixel inside at least one box belongs to the box whose annotation site is nearest (the object anchor
 * by default, the earlier region on a tie unless source painter order is supplied). Sites may describe rectangular
 * annotation footprints. Owned pixels move by their region's whole-pixel displacement; nothing else changes. Values are copied,
 * never invented or erased: a pixel only leaves the place its region no longer covers. Owned pixels are written in
 * source painter order when supplied, otherwise region order, including stationary foreground annotations.
 */
import type { FrameMarkMatch, FrameMarkRect, FrameMarkSet } from './frameMarks';

export interface FrameShiftRegion {
  /** Anchor of the object in picture pixels. */
  anchorX: number;
  anchorY: number;
  /** Optional annotation ownership sites relative to the object anchor; absent = the anchor itself. */
  sites?: readonly { x: number; y: number; width?: number; height?: number }[];
  /** Optional source painter layer and ordinal, used where annotation footprints overlap. */
  paintOrder?: readonly [number, number];
  /** Box holding the object's marks, relative to the anchor (left/top inclusive, right/bottom exclusive). */
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Displacement in picture pixels; rounded to whole pixels. */
  dx: number;
  dy: number;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  sites: readonly { x: number; y: number; width?: number; height?: number }[];
  paintOrder?: readonly [number, number];
  dx: number;
  dy: number;
}

function boxes(regions: readonly FrameShiftRegion[], width: number, height: number, clip: FrameMarkRect): Box[] {
  const cx0 = Math.max(0, Math.trunc(clip.x)),
    cy0 = Math.max(0, Math.trunc(clip.y));
  const cx1 = Math.min(width, Math.trunc(clip.x + clip.width)),
    cy1 = Math.min(height, Math.trunc(clip.y + clip.height));
  return regions.map((region) => ({
    x0: Math.max(cx0, Math.floor(region.anchorX + region.left)),
    y0: Math.max(cy0, Math.floor(region.anchorY + region.top)),
    x1: Math.min(cx1, Math.ceil(region.anchorX + region.right)),
    y1: Math.min(cy1, Math.ceil(region.anchorY + region.bottom)),
    sites: region.sites?.length
      ? region.sites.map((site) => {
          const x = region.anchorX + site.x,
            y = region.anchorY + site.y;
          // A fractional projected rectangle covers the intersecting raster pixels, including its far edge.
          return {
            x: site.width ? Math.floor(x) : x,
            y: site.height ? Math.floor(y) : y,
            width: site.width ? Math.ceil(x + site.width) - Math.floor(x) : undefined,
            height: site.height ? Math.ceil(y + site.height) - Math.floor(y) : undefined,
          };
        })
      : [{ x: region.anchorX, y: region.anchorY }],
    paintOrder: region.paintOrder,
    dx: Number.isFinite(region.dx) ? Math.round(region.dx) : 0,
    dy: Number.isFinite(region.dy) ? Math.round(region.dy) : 0,
  }));
}

/** Index of the region owning picture point (x, y), or -1 outside every box. */
function ownerAt(list: readonly Box[], x: number, y: number): number {
  let best = -1,
    distance = Infinity;
  for (let index = 0; index < list.length; index++) {
    const box = list[index]!;
    if (x < box.x0 || x >= box.x1 || y < box.y0 || y >= box.y1) continue;
    let d = Infinity;
    for (const site of box.sites) {
      const dx = Math.max(site.x - x, 0, x - site.x - Math.max(0, (site.width ?? 1) - 1));
      const dy = Math.max(site.y - y, 0, y - site.y - Math.max(0, (site.height ?? 1) - 1));
      d = Math.min(d, dx * dx + dy * dy);
    }
    const previous = list[best]?.paintOrder,
      order = box.paintOrder;
    const later = previous && order && (order[0] > previous[0] || (order[0] === previous[0] && order[1] > previous[1]));
    if (d < distance || (d === distance && later)) {
      distance = d;
      best = index;
    }
  }
  return best;
}

/**
 * A copy of the picture with every owned non-key pixel moved by its region's displacement; null when no region moves
 * anything (the caller keeps the picture as it is). Moved pixels stay inside `clip`; one moved outside it is dropped,
 * as the clip ends the picture there.
 */
export function shiftFrameRegions(
  pixels: Uint16Array,
  width: number,
  height: number,
  clip: FrameMarkRect,
  regions: readonly FrameShiftRegion[],
  key: number,
): Uint16Array | null {
  return new FrameShifter().apply(pixels, pixels, width, height, clip, regions, key)?.pixels ?? null;
}

/**
 * Matched mark art (frameMarks) moved with the pixels around it: each match takes the displacement of the region that
 * owns its box centre, so the art stays on the shifted bracket and bar of its object.
 */
export function shiftFrameMarkMatches(
  matches: readonly FrameMarkMatch[],
  set: FrameMarkSet,
  width: number,
  height: number,
  clip: FrameMarkRect,
  regions: readonly FrameShiftRegion[],
): FrameMarkMatch[] {
  const list = boxes(regions, width, height, clip);
  return matches.map((match) => {
    const template = set.templates[match.template]!;
    const owner = ownerAt(list, Math.floor(match.x + template.width / 2), Math.floor(match.y + template.height / 2));
    const box = owner < 0 ? null : list[owner]!;
    return box && (box.dx || box.dy) ? { ...match, x: match.x + box.dx, y: match.y + box.dy } : match;
  });
}

/** Picture rectangle (x, y inclusive, width/height) covering every pixel the moving regions take or write. */
export function frameShiftBounds(
  regions: readonly FrameShiftRegion[],
  width: number,
  height: number,
  clip: FrameMarkRect,
): FrameMarkRect | null {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const box of boxes(regions, width, height, clip)) {
    if ((!box.dx && !box.dy) || box.x1 <= box.x0 || box.y1 <= box.y0) continue;
    x0 = Math.min(x0, box.x0, box.x0 + box.dx);
    y0 = Math.min(y0, box.y0, box.y0 + box.dy);
    x1 = Math.max(x1, box.x1, box.x1 + box.dx);
    y1 = Math.max(y1, box.y1, box.y1 + box.dy);
  }
  if (!(x1 > x0 && y1 > y0)) return null;
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(width, x1);
  y1 = Math.min(height, y1);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

/** Union of two optional rectangles. */
export function unionRect(a: FrameMarkRect | null, b: FrameMarkRect | null): FrameMarkRect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** Side of the square cells of `BoxGrid`, in picture pixels. */
const GRID_CELL = 16;

/**
 * The boxes overlapping each square cell, in ascending box order: `ownerAt` over a cell's boxes alone is `ownerAt`
 * over the whole list (a box that does not overlap the cell cannot contain the point, and the order of the rest is
 * kept). In a 600-unit battle a few hundred moving regions made every owned pixel test every box (perf8 profile:
 * FrameShifter.apply was 5 % of the page's main thread).
 */
class BoxGrid {
  private x0 = 0;
  private y0 = 0;
  private columns = 0;
  private starts = new Int32Array(1);
  private items = new Int32Array(0);

  build(list: readonly Box[]): void {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const box of list) {
      if (box.x1 <= box.x0 || box.y1 <= box.y0) continue;
      x0 = Math.min(x0, box.x0);
      y0 = Math.min(y0, box.y0);
      x1 = Math.max(x1, box.x1);
      y1 = Math.max(y1, box.y1);
    }
    if (!(x1 > x0 && y1 > y0)) {
      this.columns = 0;
      return;
    }
    this.x0 = x0;
    this.y0 = y0;
    const columns = (this.columns = Math.ceil((x1 - x0) / GRID_CELL));
    const rows = Math.ceil((y1 - y0) / GRID_CELL);
    const cells = columns * rows;
    if (this.starts.length < cells + 1) this.starts = new Int32Array(cells + 1);
    const starts = this.starts;
    starts.fill(0, 0, cells + 1);
    const each = (box: Box, visit: (cell: number) => void) => {
      if (box.x1 <= box.x0 || box.y1 <= box.y0) return;
      const c0 = Math.floor((box.x0 - x0) / GRID_CELL),
        c1 = Math.floor((box.x1 - 1 - x0) / GRID_CELL);
      const r0 = Math.floor((box.y0 - y0) / GRID_CELL),
        r1 = Math.floor((box.y1 - 1 - y0) / GRID_CELL);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) visit(r * columns + c);
    };
    for (const box of list) each(box, (cell) => starts[cell + 1]!++);
    for (let cell = 0; cell < cells; cell++) starts[cell + 1]! += starts[cell]!;
    if (this.items.length < starts[cells]!) this.items = new Int32Array(starts[cells]! * 2);
    const fill = starts.slice(0, cells);
    list.forEach((box, index) => each(box, (cell) => (this.items[fill[cell]!++] = index)));
  }

  /** `ownerAt(list, x, y)` for a point inside the grid's boxes' bounds. */
  ownerAt(list: readonly Box[], x: number, y: number): number {
    if (!this.columns) return -1;
    const cell = Math.floor((y - this.y0) / GRID_CELL) * this.columns + Math.floor((x - this.x0) / GRID_CELL);
    let best = -1,
      distance = Infinity;
    for (let at = this.starts[cell]!, end = this.starts[cell + 1]!; at < end; at++) {
      const index = this.items[at]!;
      const box = list[index]!;
      if (x < box.x0 || x >= box.x1 || y < box.y0 || y >= box.y1) continue;
      let d = Infinity;
      for (const site of box.sites) {
        const dx = Math.max(site.x - x, 0, x - site.x - Math.max(0, (site.width ?? 1) - 1));
        const dy = Math.max(site.y - y, 0, y - site.y - Math.max(0, (site.height ?? 1) - 1));
        d = Math.min(d, dx * dx + dy * dy);
      }
      const previous = list[best]?.paintOrder,
        order = box.paintOrder;
      const later = previous && order && (order[0] > previous[0] || (order[0] === previous[0] && order[1] > previous[1]));
      if (d < distance || (d === distance && later)) {
        distance = d;
        best = index;
      }
    }
    return best;
  }
}

/**
 * shiftFrameRegions for a picture shown over several draws with changing shifts: the copy of the picture is made
 * once per `source` (an identity of the picture, not of its pixel buffer, which callers may reuse), and each later
 * shift only restores and rewrites the rectangles the previous and the new shift touch. `dirty` is where the result
 * differs from the picture.
 */
export class FrameShifter {
  private source: object | null = null;
  private buffer: Uint16Array | null = null;
  private dirty: FrameMarkRect | null = null;
  private readonly grid = new BoxGrid();
  /** Owned pixels of every region, in paint order (reused between calls). */
  private owned = new Int32Array(0);
  /** The arguments and result of the last call: the same shift drawn again (two draws a frame) is not redone. */
  private last: {
    pixels: Uint16Array;
    width: number;
    height: number;
    clip: FrameMarkRect;
    regions: readonly FrameShiftRegion[];
    key: number;
    result: { pixels: Uint16Array; dirty: FrameMarkRect };
  } | null = null;

  apply(
    source: object,
    pixels: Uint16Array,
    width: number,
    height: number,
    clip: FrameMarkRect,
    regions: readonly FrameShiftRegion[],
    key: number,
  ): { pixels: Uint16Array; dirty: FrameMarkRect } | null {
    const last = this.last;
    if (
      last &&
      this.source === source &&
      last.pixels === pixels &&
      last.regions === regions &&
      last.width === width &&
      last.height === height &&
      last.key === key &&
      last.clip.x === clip.x &&
      last.clip.y === clip.y &&
      last.clip.width === clip.width &&
      last.clip.height === clip.height
    )
      return last.result;
    this.last = null;
    const dirty = frameShiftBounds(regions, width, height, clip);
    if (!dirty || pixels.length < width * height) return null;
    if (this.source !== source || !this.buffer || this.buffer.length !== pixels.length) {
      this.buffer = pixels.slice();
      this.source = source;
    } else if (this.dirty) restore(this.buffer, pixels, width, this.dirty);
    const buffer = this.buffer;
    // Moves read the picture and write the copy, which equals the picture everywhere outside `dirty` now.
    const list = boxes(regions, width, height, clip);
    this.grid.build(list);
    const runs = new Int32Array(list.length + 1);
    let count = 0;
    const paintIndices = list
      .map((_, index) => index)
      .sort((a, b) => {
        const pa = list[a]!.paintOrder ?? [0, a],
          pb = list[b]!.paintOrder ?? [0, b];
        return pa[0]! - pb[0]! || pa[1]! - pb[1]! || a - b;
      });
    paintIndices.forEach((index, order) => {
      const box = list[index]!;
      runs[order] = count;
      for (let y = box.y0; y < box.y1; y++)
        for (let x = box.x0; x < box.x1; x++) {
          const at = y * width + x;
          if (pixels[at] === key || this.grid.ownerAt(list, x, y) !== index) continue;
          if (count === this.owned.length) {
            const grown = new Int32Array(Math.max(4096, count * 2));
            grown.set(this.owned);
            this.owned = grown;
          }
          this.owned[count++] = at;
          buffer[at] = key;
        }
    });
    runs[paintIndices.length] = count;
    const owned = this.owned;
    const cx0 = Math.max(0, Math.trunc(clip.x)),
      cy0 = Math.max(0, Math.trunc(clip.y));
    const cx1 = Math.min(width, Math.trunc(clip.x + clip.width)),
      cy1 = Math.min(height, Math.trunc(clip.y + clip.height));
    for (let order = 0; order < paintIndices.length; order++) {
      const box = list[paintIndices[order]!]!;
      for (let i = runs[order]!; i < runs[order + 1]!; i++) {
        const at = owned[i]!;
        const x = (at % width) + box.dx,
          y = Math.floor(at / width) + box.dy;
        if (x < cx0 || x >= cx1 || y < cy0 || y >= cy1) continue;
        buffer[y * width + x] = pixels[at]!;
      }
    }
    this.dirty = dirty;
    const result = { pixels: buffer, dirty };
    this.last = { pixels, width, height, clip: { ...clip }, regions, key, result };
    return result;
  }

  reset(): void {
    this.last = null;
    this.source = this.buffer = this.dirty = null;
  }
}

function restore(target: Uint16Array, source: Uint16Array, width: number, rect: FrameMarkRect): void {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    const from = y * width + rect.x;
    target.set(source.subarray(from, from + rect.width), from);
  }
}
