import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTexture, Scene, Texture, Vector3 } from 'three/webgpu';
import { AtmosphereNodes } from '../src/atmosphere';
import type { Ra2Cache } from '../src/ra2/cache';
import { SpriteLayer, readIndexedOccupancy, type SpriteInstance } from '../src/ra2/sprites';
import { loadIndexedPage } from '../src/live/library';
import { IndexedRectMasks, indexedRectMasks, indexedSourceOf } from '../src/indexedMasks';
import type { SpriteFrame } from '../../ra2-assets/src/manifest';

/**
 * The live view's ground shadow probe over a building shadow drawn from a library page: the page goes to the GPU
 * straight from its decoded bitmap (loadIndexedPage with an upload), so no pixels stay on the CPU. Live 2026-11-17
 * (SOV01UMD): 538 points inside building shadows by their masks, 3 reported by the probe (those under trees); the
 * Rhinos parked in a tower's shadow got cover 0. These tests go through that real loading path.
 */

afterEach(() => vi.unstubAllGlobals());

// A 16 x 16 page: a building shadow frame at (4, 4, 8, 8) whose left half is opaque (palette index 1).
const W = 16;
const page = new Uint8Array(W * W);
for (let y = 4; y < 12; y++) for (let x = 4; x < 8; x++) page[y * W + x] = 1;
const frame: SpriteFrame = { rect: [4, 4, 8, 8], offset: [-4, -4] };

/** Browser-like globals: the decoded bitmap can be drawn; a released page's `{ width, height }` cannot. */
function stubBrowser(fail = false) {
  const fetches: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetches.push(url);
      return fail ? { ok: false, status: 404 } : { ok: true, blob: async () => new Blob() };
    }),
  );
  const bitmaps: { width: number; height: number; close: () => void; closed: boolean }[] = [];
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => {
      const bitmap = {
        width: W,
        height: W,
        closed: false,
        close() {
          this.closed = true;
        },
      };
      bitmaps.push(bitmap);
      return bitmap;
    }),
  );
  class Canvas {
    constructor(
      public width: number,
      public height: number,
    ) {}
    getContext() {
      let source: [number, number] = [0, 0];
      return {
        clearRect() {},
        drawImage(image: unknown, sx = 0, sy = 0) {
          if (!bitmaps.includes(image as never)) throw new TypeError('not a drawable image');
          source = [sx, sy];
        },
        getImageData(_x: number, _y: number, w: number, h: number) {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) {
              const v = page[(source[1] + y) * W + source[0] + x] ?? 0;
              data[(y * w + x) * 4] = v;
              data[(y * w + x) * 4 + 3] = 255;
            }
          return { data };
        },
      };
    }
  }
  vi.stubGlobal('OffscreenCanvas', Canvas);
  return { fetches, bitmaps };
}

function layerOn(texture: Texture, instances: SpriteInstance[]) {
  const nodes = new AtmosphereNodes();
  const cache = {
    nodes,
    paletteAtlas: new DataTexture(new Uint8Array(256 * 4), 256, 1),
    paletteRow: new Map([['unit', 0]]),
    manifest: { spriteAtlas: { width: W, height: W } },
    spriteAtlas: new Texture(),
  } as unknown as Ra2Cache;
  const sprites = new SpriteLayer(cache, instances, instances.length, { texture, width: W, height: W });
  const scene = new Scene();
  scene.add(sprites.mesh);
  return { nodes, sprites };
}

const painter = { x: 0, z: 0, foundation: [1, 1] } as unknown as SpriteInstance['painter'];
// Ground point over texel (1.5, 4.5) of the frame: screen (-2.5, 0.5) from the draw point.
const px = (-2.5 / 30 + 0.5 / 15) / 2;
const pz = (0.5 / 15 - -2.5 / 30) / 2;

describe('ground shadow probe on a live library page', () => {
  it('reads the shadow frames again from the page file the GPU upload released', async () => {
    const { fetches, bitmaps } = stubBrowser();
    const texture = await loadIndexedPage('/library/page-3.png', () => {});
    // The live state: dimensions only, no CPU pixels (the root cause of cover 0 over every building shadow).
    expect(texture.image).toEqual({ width: W, height: W });
    expect(readIndexedOccupancy({ texture, width: W, height: W })).toBeNull();
    expect(indexedSourceOf(texture)).toBe('/library/page-3.png');
    const building: SpriteInstance = {
      anchor: new Vector3(10, 0, 20),
      frame,
      palette: 'unit',
      push: 0,
      shadow: true,
      painter,
    };
    const { nodes, sprites } = layerOn(texture, [building]);
    try {
      fetches.length = 0;
      // The first ask starts the read; the probe reports nothing until it is through.
      expect(sprites.groundShadowAt(10 + px, 20 + pz, 0)).toBe(0);
      await indexedRectMasks.settled();
      expect(fetches).toEqual(['/library/page-3.png']);
      expect(bitmaps.every((b) => b.closed)).toBe(true);
      expect(sprites.groundShadowAt(10 + px, 20 + pz, 0)).toBe(1);
      // The other half of the frame is lit, and nothing is read again.
      expect(sprites.groundShadowAt(10 + 0.1, 20, 0)).toBe(0);
      expect(sprites.groundShadowAt(10 + px, 20 + pz, 0)).toBe(1);
      await indexedRectMasks.settled();
      expect(fetches).toHaveLength(1);
    } finally {
      sprites.mesh.dispose();
      nodes.dispose();
    }
  });

  it('batches the rectangles asked for together into one read and never retries a failed page', async () => {
    const reader = vi.fn(async (_url: string, rects: readonly (readonly number[])[]) =>
      rects.map(([, , w, h]) => new Uint8Array(w! * h!).fill(1)),
    );
    const masks = new IndexedRectMasks(reader);
    expect(masks.get('/a.png', [0, 0, 2, 2])).toBeNull();
    expect(masks.get('/a.png', [4, 4, 3, 1])).toBeNull();
    expect(masks.get('/a.png', [0, 0, 2, 2])).toBeNull();
    await masks.settled();
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]![1]).toEqual([
      [0, 0, 2, 2],
      [4, 4, 3, 1],
    ]);
    expect(masks.get('/a.png', [4, 4, 3, 1])).toEqual(new Uint8Array(3).fill(1));

    stubBrowser(true);
    const failing = new IndexedRectMasks();
    expect(failing.get('/missing.png', [0, 0, 2, 2])).toBeNull();
    await failing.settled();
    expect(failing.get('/missing.png', [0, 0, 2, 2])).toEqual(new Uint8Array(0));
    await failing.settled();
    expect(failing.reads).toBe(1);
  });
});
