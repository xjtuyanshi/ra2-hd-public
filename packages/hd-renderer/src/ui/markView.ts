/**
 * Device-resolution drawing of the small battlefield marks the game journals as shape draws (health-bar frames, health
 * ticks, building health pips). Structural input only: which shape and frame the game drew, where, and for which
 * object; the art is the game's own frames (`_ui/pips/pips.json`). Nothing about the state is decided here: the
 * number of marks, their frames (and so their colours) and their positions are the game's.
 *
 * All marks of one object are composed once into a small picture that is cached by its content and then drawn with a
 * single image copy per frame, on whole device pixels:
 * - Frames whose crop is a solid rectangle (bar frame, ticks) are redrawn as filled rectangles on a device-pixel
 *   lattice: every tick gets the same device width, and the enclosing frame the same line weight on all sides.
 *   Plain nearest scaling at a fractional view scale gives ticks of two different widths.
 * - Frames with a shaped outline (the building pips, diagonal steps) are enlarged by repeated Scale2x (same colours and outline, finer
 *   steps) and then resampled smoothly to the device size.
 */
export interface MarkArtFrame {
  /** Crop offset inside the shape canvas and crop size, source pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Row-major RGBA8 of the crop (little-endian words: red in the low byte), alpha 0 or 255. */
  pixels: Uint32Array;
  /** The crop is a solid rectangle (no transparent pixel): block art, redrawn as rectangles on a device lattice. */
  rectilinear: boolean;
}

export interface MarkArt {
  /** Shapes in the game's mark-shape order; a frame without opaque pixels is null. */
  shapes: { width: number; height: number; frames: (MarkArtFrame | null)[] }[];
}

/** One journalled mark; coordinates are frame pixels of the tactical surface. */
export interface CommandMark {
  shape: number;
  frame: number;
  x: number;
  y: number;
  flags: number;
  owner: number;
  anchor?: { x: number; y: number };
}

/** The game's blitter flag for "the point is the centre of the shape canvas" (CC_Draw_Shape 0x200). */
export const MARK_FLAG_CENTRED = 0x200;

const rgba = (r: number, g: number, b: number) => ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;

/** One Scale2x step of a row-major RGBA8 picture (transparent outside). */
export function scale2x(pixels: Uint32Array, width: number, height: number): Uint32Array {
  const out = new Uint32Array(width * height * 4);
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : pixels[y * width + x]!);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = at(x, y),
        a = at(x, y - 1),
        b = at(x + 1, y),
        c = at(x - 1, y),
        d = at(x, y + 1);
      const row = y * 2 * width * 2 + x * 2;
      out[row] = c === a && c !== d && a !== b ? a : p;
      out[row + 1] = a === b && a !== c && b !== d ? b : p;
      out[row + width * 2] = d === c && d !== b && c !== a ? c : p;
      out[row + width * 2 + 1] = b === d && b !== a && d !== c ? d : p;
    }
  return out;
}

/**
 * Parse pips.json (`version` 1; per shape the canvas size and per frame the crop and its rows of `#rrggbb` / `.`
 * tokens). Null for anything malformed, so the game keeps drawing its own marks.
 */
export function parseMarkArt(value: unknown): MarkArt | null {
  if (!value || typeof value !== 'object') return null;
  const manifest = value as { version?: unknown; shapes?: unknown };
  if (manifest.version !== 1 || !Array.isArray(manifest.shapes) || !manifest.shapes.length) return null;
  const whole = (v: unknown, min: number, max: number): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  const shapes: MarkArt['shapes'] = [];
  for (const entry of manifest.shapes as unknown[]) {
    const shape = entry as { width?: unknown; height?: unknown; frames?: unknown } | null;
    if (!shape || !whole(shape.width, 1, 256) || !whole(shape.height, 1, 256) || !Array.isArray(shape.frames))
      return null;
    if (shape.frames.length > 256) return null;
    const frames: (MarkArtFrame | null)[] = [];
    for (const item of shape.frames as unknown[]) {
      if (item === null) {
        frames.push(null);
        continue;
      }
      const frame = item as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; rows?: unknown };
      if (
        !whole(frame.x, 0, 255) ||
        !whole(frame.y, 0, 255) ||
        !whole(frame.width, 1, 256) ||
        !whole(frame.height, 1, 256) ||
        frame.x + frame.width > shape.width ||
        frame.y + frame.height > shape.height ||
        !Array.isArray(frame.rows) ||
        frame.rows.length !== frame.height
      )
        return null;
      const pixels = new Uint32Array(frame.width * frame.height);
      for (let y = 0; y < frame.height; y++) {
        const row: unknown = frame.rows[y];
        if (typeof row !== 'string') return null;
        const tokens = row.split(' ');
        if (tokens.length !== frame.width) return null;
        for (let x = 0; x < frame.width; x++) {
          const token = tokens[x]!;
          if (token === '.') continue;
          const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(token);
          if (!match) return null;
          pixels[y * frame.width + x] = rgba(
            Number.parseInt(match[1]!, 16),
            Number.parseInt(match[2]!, 16),
            Number.parseInt(match[3]!, 16),
          );
        }
      }
      if (!pixels.some((pixel) => pixel)) frames.push(null);
      else
        frames.push({
          x: frame.x,
          y: frame.y,
          width: frame.width,
          height: frame.height,
          pixels,
          rectilinear: pixels.every((pixel) => pixel !== 0),
        });
    }
    shapes.push({ width: shape.width, height: shape.height, frames });
  }
  return { shapes };
}

/** Whether every mark has art, so the game's own drawing of them can be replaced. */
export function marksDrawable(marks: readonly CommandMark[], art: MarkArt | null): boolean {
  return !!art && marks.every((mark) => !!art.shapes[mark.shape]?.frames[mark.frame]);
}

/** Frame-pixel rectangle the game writes for a mark (its crop inside the canvas placed by the flags). */
export function markRect(
  mark: CommandMark,
  art: MarkArt,
): { left: number; top: number; width: number; height: number } | null {
  const shape = art.shapes[mark.shape],
    frame = shape?.frames[mark.frame];
  if (!shape || !frame) return null;
  const centred = (mark.flags & MARK_FLAG_CENTRED) !== 0;
  return {
    left: mark.x - (centred ? shape.width >> 1 : 0) + frame.x,
    top: mark.y - (centred ? shape.height >> 1 : 0) + frame.y,
    width: frame.width,
    height: frame.height,
  };
}

export interface PlacedMark {
  frame: MarkArtFrame;
  left: number;
  top: number;
}

/**
 * Device-pixel lattice of one axis for a group's block marks. `origin` is the first source pixel of the repeating
 * marks, `period` their pitch in source pixels and `span` the source length the pitch applies to (the inside of an
 * enclosing frame when there is one). Inside the span every period gets `pitch` device pixels, split in proportion;
 * outside it (the enclosing frame's own lines) every source pixel gets `line` device pixels.
 */
export interface MarkLattice {
  origin: number;
  period: number;
  span: number;
  pitch: number;
  line: number;
}

/** Device offset (from the lattice origin) of the boundary before source pixel `source`. */
export function latticeAt(lattice: MarkLattice, source: number): number {
  const { origin, period, span, pitch, line } = lattice;
  const rel = source - origin;
  if (rel < 0) return rel * line;
  const inside = Math.min(rel, span);
  const whole = Math.floor(inside / period);
  return whole * pitch + Math.round(((inside - whole * period) * pitch) / period) + (rel - inside) * line;
}

/**
 * Lattice of one axis: `marks` are the [start, length] extents of the group's block marks along it. A mark that
 * contains every other one with a margin is the enclosing frame; the others repeat with their own length as the
 * period when they all share it and start on multiples of it.
 */
export function markLattice(marks: readonly (readonly [number, number])[], scale: number): MarkLattice {
  const line = Math.max(1, Math.round(scale));
  const same = (a: readonly [number, number], b: readonly [number, number]) => a[0] === b[0] && a[1] === b[1];
  const frame = marks.find(
    (mark) =>
      marks.some((other) => !same(other, mark)) &&
      marks.every((other) => same(other, mark) || (other[0] > mark[0] && other[0] + other[1] < mark[0] + mark[1])),
  );
  const inner = frame ? marks.filter((mark) => !same(mark, frame)) : marks;
  const origin = Math.min(...inner.map((mark) => mark[0]));
  // Inside an enclosing frame the pitch runs to the frame's far line (its margin there equals the near one).
  const end = frame ? frame[0] + frame[1] - (origin - frame[0]) : Math.max(...inner.map((mark) => mark[0] + mark[1]));
  const length = inner[0]![1];
  const regular = inner.every((mark) => mark[1] === length && (mark[0] - origin) % length === 0);
  const period = regular ? length : 1;
  const span = Math.max(period, end - origin);
  return { origin, period, span, pitch: Math.max(period, Math.round(period * scale)), line };
}

/** A canvas the composed picture is drawn into; `HTMLCanvasElement` and `OffscreenCanvas` both fit. */
export interface MarkCanvas {
  width: number;
  height: number;
  getContext(kind: '2d'): MarkContext | null;
}
export interface MarkContext {
  fillStyle: unknown;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: string;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(image: never, x: number, y: number, width: number, height: number): void;
  createImageData(width: number, height: number): { data: Uint8ClampedArray };
  putImageData(image: never, x: number, y: number): void;
}

export interface MarkSprite {
  canvas: MarkCanvas | null;
  /** Device offset of the canvas from the group's device origin, and the source point that origin stands for. */
  dx: number;
  dy: number;
  originX: number;
  originY: number;
}

const css = (pixel: number) => `rgb(${pixel & 255},${(pixel >>> 8) & 255},${(pixel >>> 16) & 255})`;
/** Scale2x steps for diagonal frames: 8x the source, resampled down to the device size. */
const SMOOTH_STEPS = 3;

/** Composes the marks of one object (already placed in frame pixels) at `scale` device pixels per frame pixel. */
export function composeMarks(
  placed: readonly PlacedMark[],
  scale: number,
  createCanvas: (width: number, height: number) => MarkCanvas | null,
): MarkSprite {
  const blocks = placed.filter((mark) => mark.frame.rectilinear);
  const latticeX = blocks.length ? markLattice(blocks.map((m) => [m.left, m.frame.width] as const), scale) : null;
  const latticeY = blocks.length ? markLattice(blocks.map((m) => [m.top, m.frame.height] as const), scale) : null;
  const originX = latticeX ? latticeX.origin : placed[0]!.left,
    originY = latticeY ? latticeY.origin : placed[0]!.top;
  const boxes = placed.map((mark) => {
    if (mark.frame.rectilinear && latticeX && latticeY) {
      return {
        left: latticeAt(latticeX, mark.left),
        top: latticeAt(latticeY, mark.top),
        right: latticeAt(latticeX, mark.left + mark.frame.width),
        bottom: latticeAt(latticeY, mark.top + mark.frame.height),
      };
    }
    const left = Math.round((mark.left - originX) * scale),
      top = Math.round((mark.top - originY) * scale);
    return {
      left,
      top,
      right: left + Math.max(1, Math.round(mark.frame.width * scale)),
      bottom: top + Math.max(1, Math.round(mark.frame.height * scale)),
    };
  });
  const dx = Math.min(...boxes.map((box) => box.left)),
    dy = Math.min(...boxes.map((box) => box.top));
  const width = Math.max(...boxes.map((box) => box.right)) - dx,
    height = Math.max(...boxes.map((box) => box.bottom)) - dy;
  const canvas = width > 0 && height > 0 && width <= 4096 && height <= 4096 ? createCanvas(width, height) : null;
  const ctx = canvas?.getContext('2d') ?? null;
  if (!canvas || !ctx) return { canvas: null, dx, dy, originX, originY };
  placed.forEach((mark, index) => {
    const { frame } = mark;
    const box = boxes[index]!;
    if (frame.rectilinear && latticeX && latticeY) {
      // Row runs of one colour, as rectangles between lattice lines.
      for (let y = 0; y < frame.height; y++) {
        const y0 = latticeAt(latticeY, mark.top + y) - dy,
          y1 = latticeAt(latticeY, mark.top + y + 1) - dy;
        for (let x = 0; x < frame.width; ) {
          const pixel = frame.pixels[y * frame.width + x]!;
          let end = x + 1;
          while (end < frame.width && frame.pixels[y * frame.width + end] === pixel) end++;
          if (pixel) {
            const x0 = latticeAt(latticeX, mark.left + x) - dx;
            ctx.fillStyle = css(pixel);
            ctx.fillRect(x0, y0, latticeAt(latticeX, mark.left + end) - dx - x0, y1 - y0);
          }
          x = end;
        }
      }
      return;
    }
    let pixels = frame.pixels,
      w = frame.width,
      h = frame.height;
    for (let step = 0; step < SMOOTH_STEPS; step++) {
      pixels = scale2x(pixels, w, h);
      w *= 2;
      h *= 2;
    }
    const source = createCanvas(w, h);
    const sourceCtx = source?.getContext('2d');
    if (!source || !sourceCtx) return;
    const image = sourceCtx.createImageData(w, h);
    new Uint32Array(image.data.buffer, image.data.byteOffset, w * h).set(pixels);
    sourceCtx.putImageData(image as never, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source as never, box.left - dx, box.top - dy, box.right - box.left, box.bottom - box.top);
  });
  return { canvas, dx, dy, originX, originY };
}

/** Cache of composed pictures, keyed by content; cleared when the scale or the art changes. */
export interface MarkSpriteCache {
  scale: number;
  art: MarkArt | null;
  sprites: Map<string, MarkSprite>;
}
export function createMarkSpriteCache(): MarkSpriteCache {
  return { scale: 0, art: null, sprites: new Map() };
}
const SPRITE_LIMIT = 768;

/** Where a group of marks was drawn, device pixels (diagnostics and measurements). */
export interface DrawnMarkGroup {
  owner: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Frame pixels the group was moved by to follow its object. */
  moveX: number;
  moveY: number;
}

/**
 * Draws the journalled marks. Consecutive marks of one owner are one group. `presented(owner, anchor)` gives the
 * frame-pixel point at which the host presents that object now; the group is moved by its distance from the
 * `anchor` the game drew the marks around, so marks stay attached to the object exactly as in the game's own picture
 * (null or no anchor: drawn where the game drew them). The group lands on whole device pixels, so its picture is
 * never resampled. `drawn` receives one entry per group.
 */
export function drawCommandMarks(
  ctx: { drawImage(image: never, x: number, y: number): void },
  marks: readonly CommandMark[],
  art: MarkArt,
  scale: number,
  cache: MarkSpriteCache,
  createCanvas: (width: number, height: number) => MarkCanvas | null,
  presented?: ((owner: number, anchor: { x: number; y: number }) => { x: number; y: number } | null) | null,
  drawn?: DrawnMarkGroup[],
): void {
  if (!(scale > 0)) return;
  if (cache.scale !== scale || cache.art !== art) {
    cache.scale = scale;
    cache.art = art;
    cache.sprites.clear();
  }
  for (let start = 0; start < marks.length; ) {
    let end = start + 1;
    while (end < marks.length && marks[end]!.owner === marks[start]!.owner) end++;
    const first = marks[start]!;
    const placed: PlacedMark[] = [];
    let key = '';
    let baseX = 0,
      baseY = 0;
    const seen = new Set<string>();
    for (let i = start; i < end; i++) {
      const mark = marks[i]!;
      const rect = markRect(mark, art);
      if (!rect) continue;
      // The game can issue an object's marks twice in one frame (seen for selected buildings): the same picture.
      const same = `${mark.shape}.${mark.frame}.${rect.left}.${rect.top}`;
      if (seen.has(same)) continue;
      seen.add(same);
      if (!placed.length) {
        baseX = rect.left;
        baseY = rect.top;
      }
      placed.push({ frame: art.shapes[mark.shape]!.frames[mark.frame]!, left: rect.left, top: rect.top });
      key += `${mark.shape}.${mark.frame}.${rect.left - baseX}.${rect.top - baseY};`;
    }
    start = end;
    if (!placed.length) continue;
    let sprite = cache.sprites.get(key);
    if (!sprite) {
      if (cache.sprites.size >= SPRITE_LIMIT) cache.sprites.clear();
      const composed = composeMarks(placed, scale, createCanvas);
      // Keep the origin relative to the first mark, so the picture serves every position of this content.
      sprite = { ...composed, originX: composed.originX - baseX, originY: composed.originY - baseY };
      cache.sprites.set(key, sprite);
    }
    if (!sprite.canvas) continue;
    const at = first.anchor && presented ? presented(first.owner, first.anchor) : null;
    const moveX = at && first.anchor ? at.x - first.anchor.x : 0,
      moveY = at && first.anchor ? at.y - first.anchor.y : 0;
    const x = Math.round((baseX + sprite.originX + moveX) * scale) + sprite.dx,
      y = Math.round((baseY + sprite.originY + moveY) * scale) + sprite.dy;
    ctx.drawImage(sprite.canvas as never, x, y);
    drawn?.push({ owner: first.owner, x, y, width: sprite.canvas.width, height: sprite.canvas.height, moveX, moveY });
  }
}
