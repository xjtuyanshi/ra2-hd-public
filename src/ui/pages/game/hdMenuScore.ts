/**
 * HD skirmish score page (YR dialog 264): the side's score art (backdrop + row bars) at device resolution and the
 * game's own texts redrawn as vector text.
 *
 * Nothing here is guessed from the snapshot alone. The game draws a row bar only for the rows in use, reveals rows
 * and counters over time, and colours every name and number with its player's colour. Each verified native picture is
 * therefore read back at 1x: the backdrop side is the side whose original art matches the picture below the rows, a
 * row is drawn when its pixels match that side's bar picture (and not drawn when they match the plain backdrop), and
 * a text's colour is the most frequent colour of the ink the game put inside the text's control. Anything that
 * matches neither (an unknown side, a half-painted row) leaves the whole original page on screen.
 */
import type { MenuControlSnapshot, MenuSnapshot } from '../../../vm86/menuSnapshot';
import type { VmFrame } from '../../../vm86/win32';
import { extractFrameRgbRegion } from '../../../graphics/pixelRegionUpscale';
import { YR_SCORE_ROW_FRAMES, yrScoreTextControl } from '../../../games/yr/hdMenus';

export interface ScoreSideArt {
  /** Device-resolution backdrop (the left art at `scale`). */
  plain: string;
  /** The same backdrop with all ten row bars pasted, at `scale`; drawn rows are cut from it. */
  bars: string;
  /** The original 1x pictures, used only to read back what the game drew. */
  plain1x: string;
  bars1x: string;
}
export interface ScoreArtManifest {
  scale: number;
  /** Size of the left art in game pixels. */
  size: [number, number];
  /** First row bar: x, y, width, height in game pixels; each later row is `height` lower. */
  row: [number, number, number, number];
  sides: Record<string, ScoreSideArt>;
  /** The game font's digit bitmaps (`ScoreDigits`), used to read the counters the game is counting up. */
  digits?: string;
}

/** 1-bit digit glyphs of the game's own bitmap font: rows of '0'/'1', all `height` rows, drawn at the control top. */
export interface ScoreDigits {
  height: number;
  spacing: number;
  glyphs: Record<string, { width: number; rows: string[] }>;
}

export function validScoreDigits(value: unknown): value is ScoreDigits {
  const d = value as ScoreDigits | null | undefined;
  return (
    !!d &&
    Number.isInteger(d.height) &&
    d.height > 0 &&
    d.height <= 64 &&
    Number.isInteger(d.spacing) &&
    !!d.glyphs &&
    '0123456789'.split('').every((c) => {
      const g = d.glyphs[c];
      return (
        !!g &&
        Number.isInteger(g.width) &&
        g.width > 0 &&
        g.width <= 32 &&
        Array.isArray(g.rows) &&
        g.rows.length === d.height &&
        g.rows.every((row) => typeof row === 'string' && row.length === g.width && /^[01]+$/.test(row)) &&
        g.rows.some((row) => row.includes('1'))
      );
    })
  );
}

/**
 * Read a right- or left-aligned run of digits the game drew, glyph by glyph: each ink column run must be exactly one
 * digit bitmap (ones and zeros) placed at the control top. Anything else is not a number the game drew (null).
 */
export function readScoreDigits(mask: Uint8Array, width: number, height: number, digits: ScoreDigits): string | null {
  const glyphs = Object.entries(digits.glyphs)
    .filter(([c]) => /^\d$/.test(c))
    .map(([c, g]) => ({
      c,
      width: g.width,
      rows: g.rows,
      left: Math.min(...g.rows.map((r) => (r.indexOf('1') < 0 ? 99 : r.indexOf('1')))),
    }));
  const columnInk = (x: number) => {
    for (let y = 0; y < height; y++) if (mask[y * width + x]) return true;
    return false;
  };
  let out = '';
  let x = 0;
  while (x < width) {
    if (!columnInk(x)) {
      x++;
      continue;
    }
    let found: { c: string; end: number } | null = null;
    for (const g of glyphs) {
      const x0 = x - g.left;
      if (x0 < 0 || x0 + g.width > width) continue;
      let ok = true;
      for (let gy = 0; gy < digits.height && ok; gy++)
        for (let gx = 0; gx < g.width; gx++) {
          const bit = g.rows[gy]!.charCodeAt(gx) === 49;
          const on = gy < height && mask[gy * width + x0 + gx] === 1;
          if (bit !== on) {
            ok = false;
            break;
          }
        }
      if (ok) {
        if (found) return null;
        found = { c: g.c, end: x0 + g.width };
      }
    }
    if (!found) return null;
    out += found.c;
    x = found.end;
  }
  return out;
}

export function validScoreArtManifest(value: unknown, validFile: (file: string) => boolean): value is ScoreArtManifest {
  const spec = value as ScoreArtManifest | null | undefined;
  return (
    !!spec &&
    Number.isInteger(spec.scale) &&
    spec.scale >= 1 &&
    spec.scale <= 8 &&
    Array.isArray(spec.size) &&
    spec.size.length === 2 &&
    spec.size.every((v) => Number.isInteger(v) && v > 0) &&
    Array.isArray(spec.row) &&
    spec.row.length === 4 &&
    spec.row.every((v) => Number.isInteger(v) && v >= 0) &&
    spec.row[2] > 0 &&
    spec.row[3] > 0 &&
    spec.row[0] + spec.row[2] <= spec.size[0] &&
    spec.row[1] + spec.row[3] * YR_SCORE_ROW_FRAMES.length <= spec.size[1] &&
    !!spec.sides &&
    typeof spec.sides === 'object' &&
    Object.keys(spec.sides).length > 0 &&
    (spec.digits === undefined || (typeof spec.digits === 'string' && validFile(spec.digits))) &&
    Object.values(spec.sides).every(
      (side) =>
        !!side &&
        [side.plain, side.bars, side.plain1x, side.bars1x].every((f) => typeof f === 'string' && validFile(f)),
    )
  );
}

interface LoadedSide {
  key: string;
  plain1x: Uint8ClampedArray;
  bars1x: Uint8ClampedArray;
  plain?: ImageBitmap;
  bars?: ImageBitmap;
}

/** A drawn text: its main colour, horizontal ink extent (game px) and the ink colour of each column of its control. */
export interface ScoreInk {
  colour: string;
  left: number;
  right: number;
  /** Per control column (from rect.x): the ink colour drawn there, or null. */
  columns: (string | null)[];
}

const hex = (key: number) => `#${key.toString(16).padStart(6, '0')}`;

/** What a verified native picture shows: the side, which rows carry a bar, and each drawn text's ink colour. */
export interface ScorePlan {
  side: string;
  rows: boolean[];
  /** All-digit texts read glyph by glyph from the picture (the counters while they count up). */
  numbers: Map<number, string>;
  /** Drawn texts: ink colour and the horizontal ink extent (game pixels) the game painted inside the control. */
  ink: Map<number, ScoreInk>;
}

/**
 * The page before the game has drawn anything onto it: the plain backdrop of `side`, no row bars, no texts. What the
 * early score backdrop (hdMenuScoreEarly.ts) paints while the dialog's verified picture does not exist yet.
 */
export function backdropScorePlan(side: string): ScorePlan {
  return { side, rows: YR_SCORE_ROW_FRAMES.map(() => false), numbers: new Map(), ink: new Map() };
}

export interface HdMenuScoreRenderer {
  /**
   * The plan for this picture: null when not certain (keep the original), undefined while the 1x art loads.
   * An unverified picture (a held stand-in) reuses the last plan read from a verified one.
   */
  plan(view: MenuSnapshot, frame: VmFrame | null | undefined, verified: boolean): ScorePlan | null | undefined;
  /** Why the last read was not certain (diagnostics only). */
  readonly reason: string | undefined;
  /**
   * Fetch and decode the 1x art and the device art of one side ahead of its score page (polish5: the first 0.2-0.55 s
   * of the page showed the original picture while both were decoded after the dialog was identified).
   */
  prefetch(side: string): void;
  /** Paint backdrop and drawn row bars in game coordinates; false until the side's device art is loaded. */
  drawBackground(ctx: CanvasRenderingContext2D, plan: ScorePlan): boolean;
  /** Another page is on screen: free the device-resolution art (the small 1x art stays for the next score page). */
  release(): void;
  dispose(): void;
}

/** Per-channel tolerance between the RGB565 picture and the palette art (5/6-bit rounding). */
const TOLERANCE = 14;
/** A text pixel differs from the art under it by more than this sum of channel differences (above 3 x TOLERANCE). */
const INK_DIFFERENCE = 48;
/** Any pixel of the chosen text colour that differs from the art at all (beyond RGB565 rounding) is ink. */
const INK_EDGE = 20;

/** Analysis of one verified picture; exported for tests. */
export function readScorePlan(
  view: MenuSnapshot,
  frame: VmFrame,
  spec: Pick<ScoreArtManifest, 'size' | 'row'>,
  sides: Iterable<{ key: string; plain1x: Uint8ClampedArray; bars1x: Uint8ClampedArray }>,
  digits?: ScoreDigits | null,
  why?: { reason?: string },
): ScorePlan | null {
  const fail = (reason: string) => {
    if (why) why.reason = reason;
    return null;
  };
  const [artW, artH] = spec.size;
  const [rowX, rowY, rowW, rowH] = spec.row;
  if (frame.width !== view.width || frame.height !== view.height || frame.width < artW || frame.height < artH)
    return null;
  const near = (art: Uint8ClampedArray, index: number, rgb: Uint8Array, offset: number) =>
    Math.abs(art[index]! - rgb[offset]!) <= TOLERANCE &&
    Math.abs(art[index + 1]! - rgb[offset + 1]!) <= TOLERANCE &&
    Math.abs(art[index + 2]! - rgb[offset + 2]!) <= TOLERANCE;
  // The side: the art below the ten rows (never covered by bars or texts) must match exactly one side's original.
  const top = rowY + rowH * YR_SCORE_ROW_FRAMES.length + 4;
  const probe = { x: 8, y: top, width: artW - 16, height: artH - 8 - top };
  if (probe.height < 8 || probe.width < 8) return null;
  const below = extractFrameRgbRegion(frame, probe);
  if (!below) return null;
  let side: { key: string; plain1x: Uint8ClampedArray; bars1x: Uint8ClampedArray } | null = null;
  for (const candidate of sides) {
    let match = 0;
    let total = 0;
    for (let y = 0; y < probe.height; y += 3)
      for (let x = 0; x < probe.width; x += 3, total++)
        if (near(candidate.plain1x, ((probe.y + y) * artW + probe.x + x) * 4, below.rgb, (y * probe.width + x) * 3))
          match++;
    if (match >= total * 0.97) {
      if (side) return null;
      side = candidate;
    }
  }
  if (!side) return fail('side');
  const bars = side.bars1x;
  const plainArt = side.plain1x;
  const region = extractFrameRgbRegion(frame, {
    x: rowX,
    y: rowY,
    width: rowW,
    height: rowH * YR_SCORE_ROW_FRAMES.length,
  });
  if (!region) return null;
  const rows: boolean[] = [];
  for (let row = 0; row < YR_SCORE_ROW_FRAMES.length; row++) {
    let bar = 0;
    let plain = 0;
    let total = 0;
    for (let y = row * rowH; y < (row + 1) * rowH; y++)
      for (let x = 0; x < rowW; x++) {
        const art = ((rowY + y) * artW + rowX + x) * 4;
        const p = (y * rowW + x) * 3;
        // Only pixels where the bar picture differs from the backdrop can tell the two apart.
        if (
          Math.abs(bars[art]! - plainArt[art]!) +
            Math.abs(bars[art + 1]! - plainArt[art + 1]!) +
            Math.abs(bars[art + 2]! - plainArt[art + 2]!) <
          48
        )
          continue;
        total++;
        if (near(bars, art, region.rgb, p)) bar++;
        else if (near(plainArt, art, region.rgb, p)) plain++;
      }
    if (total < 200) return fail(`row${row}:evidence`);
    if (bar >= total * 0.75) rows.push(true);
    else if (plain >= total * 0.75) rows.push(false);
    else return fail(`row${row}:${bar}/${plain}/${total}`);
  }
  const ink = new Map<number, ScoreInk>();
  const numbers = new Map<number, string>();
  for (const control of view.controls) {
    if (!control.visible || !yrScoreTextControl(control.id) || !control.text) continue;
    const r = control.rect;
    if (r.x < 0 || r.y < 0 || r.x + r.width > artW || r.y + r.height > artH) return null;
    const area = extractFrameRgbRegion(frame, r);
    if (!area) return null;
    const counts = new Map<number, number>();
    const keys = new Int32Array(r.width * r.height).fill(-1);
    for (let y = 0; y < r.height; y++)
      for (let x = 0; x < r.width; x++) {
        const gy = r.y + y;
        const gx = r.x + x;
        const row = Math.floor((gy - rowY) / rowH);
        const onBar = gy >= rowY && row < rows.length && rows[row] && gx >= rowX && gx < rowX + rowW;
        const art = onBar ? bars : plainArt;
        const i = (gy * artW + gx) * 4;
        const p = (y * r.width + x) * 3;
        const diff =
          Math.abs(art[i]! - area.rgb[p]!) +
          Math.abs(art[i + 1]! - area.rgb[p + 1]!) +
          Math.abs(art[i + 2]! - area.rgb[p + 2]!);
        // The game pulses some texts towards the bar colour: a pixel of the text colour can sit close to the art.
        // The colour is chosen from clearly different pixels; the glyph mask takes every pixel of that colour.
        if (diff < INK_EDGE) continue;
        const key = (area.rgb[p]! << 16) | (area.rgb[p + 1]! << 8) | area.rgb[p + 2]!;
        keys[y * r.width + x] = key;
        if (diff >= INK_DIFFERENCE) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    // Text colours: every colour the game used for clearly visible ink (the page types new characters in a lighter
    // colour that settles to the player's colour, and pulses some rows), each with at least a few pixels.
    const colours = new Set<number>();
    let best = -1;
    let most = 0;
    for (const [key, count] of counts) {
      if (count >= 3) colours.add(key);
      if (count > most) {
        most = count;
        best = key;
      }
    }
    // No ink: the game has not drawn this text (yet); the HD page leaves it absent as well.
    if (!colours.size) continue;
    const mask = new Uint8Array(keys.length);
    let left = r.width;
    let right = -1;
    const columnCounts: Map<number, number>[] = Array.from({ length: r.width }, () => new Map());
    for (let i = 0; i < keys.length; i++)
      if (colours.has(keys[i]!)) {
        mask[i] = 1;
        const x = i % r.width;
        if (x < left) left = x;
        if (x > right) right = x;
        columnCounts[x]!.set(keys[i]!, (columnCounts[x]!.get(keys[i]!) ?? 0) + 1);
      }
    const columns = columnCounts.map((m) => {
      let key = -1;
      let n = 0;
      for (const [k, c] of m)
        if (c > n) {
          n = c;
          key = k;
        }
      return key;
    });
    ink.set(control.id, {
      colour: hex(best),
      left: r.x + left,
      right: r.x + right + 1,
      columns: columns.map((key) => (key < 0 ? null : hex(key))),
    });
    if (/^\d+$/.test(control.text)) {
      if (!digits) return null;
      const value = readScoreDigits(mask, r.width, r.height, digits);
      if (value === null) return fail(`digits:${control.id}`);
      numbers.set(control.id, value);
    }
  }
  return { side: side.key, rows, ink, numbers };
}

export function createHdMenuScoreRenderer(
  spec: ScoreArtManifest,
  load: (file: string) => Promise<ImageBitmap>,
  onLoaded: () => void,
  loadJson?: (file: string) => Promise<unknown>,
): HdMenuScoreRenderer {
  const loadDigits = async (): Promise<ScoreDigits | null> => {
    if (!spec.digits || !loadJson) return null;
    const value = await loadJson(spec.digits);
    if (!validScoreDigits(value)) throw new Error('Score digit glyphs invalid');
    return value;
  };
  const [artW, artH] = spec.size;
  const [rowX, rowY, rowW, rowH] = spec.row;
  const sides = new Map<string, LoadedSide>();
  let small: Promise<void> | null = null;
  let failed = false;
  const pending = new Set<string>();
  let disposed = false;
  let last: { frame: VmFrame; generation: number | undefined; plan: ScorePlan | null } | null = null;
  let held: ScorePlan | null = null;
  let digits: ScoreDigits | null = null;
  const why: { reason?: string } = {};

  const pixels = async (file: string) => {
    const bitmap = await load(file);
    try {
      if (bitmap.width !== artW || bitmap.height !== artH) throw new Error(`Score art ${file} has the wrong size`);
      const surface = new OffscreenCanvas(artW, artH);
      const context = surface.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Score art surface unavailable');
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, artW, artH).data;
    } finally {
      bitmap.close();
    }
  };
  // Nothing is fetched before a score dialog is identified or prefetched (the match is ending); device art only for
  // the side on screen or the prefetched side.
  const loadSmall = () =>
    (small ??= Promise.all([
      loadDigits(),
      ...Object.entries(spec.sides).map(async ([key, side]) => {
        const [plain1x, bars1x] = await Promise.all([pixels(side.plain1x), pixels(side.bars1x)]);
        return { key, plain1x, bars1x } satisfies LoadedSide;
      }),
    ]).then(
      ([font, ...loaded]) => {
        if (disposed) return;
        digits = font;
        for (const side of loaded) sides.set(side.key, side);
        onLoaded();
      },
      (error) => {
        failed = true;
        console.warn('[HD] Score art unavailable; retaining the original score page', error);
      },
    ));
  const loadLarge = (side: LoadedSide) => {
    if (side.plain || pending.has(side.key) || failed) return;
    pending.add(side.key);
    const art = spec.sides[side.key]!;
    void Promise.all([load(art.plain), load(art.bars)]).then(
      ([plain, bars]) => {
        pending.delete(side.key);
        if (disposed) {
          plain.close();
          bars.close();
          return;
        }
        if (plain.width !== artW * spec.scale || bars.width !== artW * spec.scale) {
          plain.close();
          bars.close();
          failed = true;
          return;
        }
        side.plain = plain;
        side.bars = bars;
        onLoaded();
      },
      (error) => {
        pending.delete(side.key);
        failed = true;
        console.warn('[HD] Score art unavailable; retaining the original score page', error);
      },
    );
  };

  return {
    get reason() {
      return why.reason;
    },
    plan(view, frame, verified) {
      if (failed) return null;
      if (sides.size === 0) {
        void loadSmall();
        return undefined;
      }
      if (!verified || !frame) return held;
      if (last && last.frame === frame && last.generation === view.generation) return last.plan;
      why.reason = undefined;
      const plan = readScorePlan(view, frame, spec, sides.values(), digits, why);
      last = { frame, generation: view.generation, plan };
      held = plan;
      if (plan) loadLarge(sides.get(plan.side)!);
      return plan;
    },
    prefetch(key) {
      if (failed || disposed || !spec.sides[key]) return;
      if (sides.size === 0) {
        void loadSmall().then(() => {
          const side = sides.get(key);
          if (side && !disposed) loadLarge(side);
        });
        return;
      }
      const side = sides.get(key);
      if (side) loadLarge(side);
    },
    drawBackground(ctx, plan) {
      const side = sides.get(plan.side);
      if (!side?.plain || !side.bars) {
        if (side) loadLarge(side);
        return false;
      }
      ctx.drawImage(side.plain, 0, 0, artW, artH);
      const s = side.bars.width / artW;
      plan.rows.forEach((drawn, row) => {
        if (!drawn) return;
        const y = rowY + row * rowH;
        ctx.drawImage(side.bars!, rowX * s, y * s, rowW * s, rowH * s, rowX, y, rowW, rowH);
      });
      return true;
    },
    release() {
      for (const side of sides.values()) {
        side.plain?.close();
        side.bars?.close();
        side.plain = side.bars = undefined;
      }
      last = null;
      held = null;
    },
    dispose() {
      disposed = true;
      for (const side of sides.values()) {
        side.plain?.close();
        side.bars?.close();
      }
      sides.clear();
      last = null;
      held = null;
    },
  };
}

/** Horizontal alignment of a YR Static from its SS_ style bits (left, centre, right). */
export function scoreTextAlign(control: Pick<MenuControlSnapshot, 'style'>): 'left' | 'center' | 'right' {
  const kind = control.style & 0x1f;
  return kind === 1 ? 'center' : kind === 2 ? 'right' : 'left';
}
