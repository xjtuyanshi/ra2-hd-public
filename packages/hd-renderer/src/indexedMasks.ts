import type { Texture } from 'three/webgpu';

/**
 * CPU masks of rectangles of immutable indexed atlas pages, read again from the page's file after the GPU upload has
 * released its pixels.
 *
 * The live view uploads every indexed page straight from the decoded bitmap (loadIndexedPage with an upload) and keeps
 * only its dimensions afterwards, and even the CPU fallback drops its bytes after the first upload: on the main thread
 * nothing of the page's pixels survives. A CPU reader that needs a few frames of such a page (the ground shadow probe,
 * SpriteLayer.groundShadowAt) asks for their rectangles here. The first request of a rectangle starts a read and returns
 * null; requests made in the same task are batched into one fetch and one decode of the page, the rectangles are cut
 * out on an offscreen canvas, and the decoded page is closed right away. Reads run one at a time across all pages, so
 * at most one extra decoded page exists at once. A rectangle that failed to read stays empty (never retried): a page
 * that cannot be read again only loses the probe, never the picture.
 */

const sources = new WeakMap<Texture, string>();

/** Records where the indexed pixels of `texture` can be fetched again (the page's own file). */
export function setIndexedSource(texture: Texture, url: string): void {
  sources.set(texture, url);
}

/** The file an indexed texture was loaded from, when its loader recorded one. */
export function indexedSourceOf(texture: Texture): string | undefined {
  return sources.get(texture);
}

export type MaskRect = readonly [number, number, number, number];

/** Reads the occupancy (1 = nonzero index) of each rectangle of the indexed page at `url`, row-major per rectangle. */
export type MaskRectReader = (url: string, rects: readonly MaskRect[]) => Promise<Uint8Array[]>;

/** Default reader: fetch, one decode without colour conversion, rectangles cut out on one reused offscreen canvas. */
export async function readIndexedRects(url: string, rects: readonly MaskRect[]): Promise<Uint8Array[]> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  try {
    let width = 1;
    let height = 1;
    for (const [, , w, h] of rects) {
      width = Math.max(width, w);
      height = Math.max(height, h);
    }
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Indexed masks require an OffscreenCanvas 2D context');
    try {
      return rects.map(([x, y, w, h]) => {
        const out = new Uint8Array(Math.max(0, w * h));
        if (w <= 0 || h <= 0) return out;
        context.clearRect(0, 0, w, h);
        context.drawImage(bitmap as unknown as CanvasImageSource, x, y, w, h, 0, 0, w, h);
        const pixels = context.getImageData(0, 0, w, h).data;
        for (let i = 0; i < out.length; i++) out[i] = pixels[i * 4]! > 0 && pixels[i * 4 + 3]! > 0 ? 1 : 0;
        return out;
      });
    } finally {
      canvas.width = canvas.height = 1;
    }
  } finally {
    bitmap.close();
  }
}

const EMPTY = new Uint8Array(0);

export class IndexedRectMasks {
  /** url -> rect key -> mask (EMPTY after a failed read). */
  private readonly masks = new Map<string, Map<string, Uint8Array>>();
  /** url -> rects asked for and not yet read (queued or in flight). */
  private readonly wanted = new Map<string, Map<string, MaskRect>>();
  private readonly queued = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  /** Page reads so far (each is one fetch and one decode). */
  reads = 0;

  constructor(private readonly reader: MaskRectReader = readIndexedRects) {}

  /**
   * The occupancy of `rect` (x, y, width, height) on the page at `url`, row-major: width * height bytes once read
   * (length 0 after a failed read), null while it is being read (the first call starts the read).
   */
  get(url: string, rect: readonly number[]): Uint8Array | null {
    const key = `${rect[0]},${rect[1]},${rect[2]},${rect[3]}`;
    const mask = this.masks.get(url)?.get(key);
    if (mask) return mask;
    let wanted = this.wanted.get(url);
    if (!wanted) this.wanted.set(url, (wanted = new Map()));
    if (!wanted.has(key)) {
      wanted.set(key, [rect[0]!, rect[1]!, rect[2]!, rect[3]!]);
      if (!this.queued.has(url)) {
        this.queued.add(url);
        // Behind the reads in flight: the other rectangles asked for in the meantime join the same read.
        this.chain = this.chain.then(() => this.read(url));
      }
    }
    return null;
  }

  /** Resolves when every read requested so far has finished (tests, tooling). */
  settled(): Promise<void> {
    return this.chain;
  }

  private async read(url: string): Promise<void> {
    this.queued.delete(url);
    const wanted = this.wanted.get(url);
    if (!wanted || wanted.size === 0) return;
    const entries = [...wanted];
    let masks: Uint8Array[] | null;
    try {
      this.reads++;
      masks = await this.reader(
        url,
        entries.map(([, rect]) => rect),
      );
    } catch {
      masks = null;
    }
    let done = this.masks.get(url);
    if (!done) this.masks.set(url, (done = new Map()));
    entries.forEach(([key, rect], i) => {
      const mask = masks?.[i];
      done.set(key, mask && mask.length === rect[2] * rect[3] ? mask : EMPTY);
      wanted.delete(key);
    });
  }
}

/** The masks every sprite layer shares (pages are immutable; masks live as long as the page's file does). */
export const indexedRectMasks = new IndexedRectMasks();
