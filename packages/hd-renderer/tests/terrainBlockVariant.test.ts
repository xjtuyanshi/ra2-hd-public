import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadTerrainBlockVariant } from '../src/ra2/cache';

/** A complete-chain 4x4-block HDTC file of `width` x `height` texels. */
function blocks(width: number, height: number) {
  const count = 1 + Math.floor(Math.log2(Math.max(width, height)));
  const sizes = Array.from(
    { length: count },
    (_, l) => Math.ceil(Math.max(1, width >> l) / 4) * Math.ceil(Math.max(1, height >> l) / 4) * 16,
  );
  const bytes = new ArrayBuffer(20 + sizes.reduce((sum, n) => sum + 4 + n, 0));
  const view = new DataView(bytes);
  [0x43544448, 1, width, height, count].forEach((v, i) => view.setUint32(i * 4, v, true));
  let offset = 20;
  for (const n of sizes) {
    view.setUint32(offset, n, true);
    offset += 4 + n;
  }
  return bytes;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('whole-map terrain block variant', () => {
  const materials = {
    version: 1 as const,
    terrainMap: 'terrain-map@2x-rd.png',
    terrainMapCompressed: {
      'terrain-map@2x-rd.png': [{ file: 'rd.astc4x4.hdtc', format: 'astc4x4' as const, width: 16, height: 12 }],
    },
  };

  it('is used only for the file it was made from, and only with the device format', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const ref = { width: 16, height: 10 };
    expect(await loadTerrainBlockVariant('/m/', materials, 'terrain-map@2x.png', ref, ['astc4x4'])).toBeNull();
    expect(await loadTerrainBlockVariant('/m/', materials, 'terrain-map@2x-rd.png', ref, undefined)).toBeNull();
    expect(await loadTerrainBlockVariant('/m/', materials, 'terrain-map@2x-rd.png', ref, Promise.resolve([]))).toBeNull();
    expect(await loadTerrainBlockVariant('/m/', null, 'terrain-map@2x-rd.png', ref, ['astc4x4'])).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('scales composite UVs onto a copy padded to the block size', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => blocks(16, 12) });
    vi.stubGlobal('fetch', fetch);
    const got = await loadTerrainBlockVariant(
      '/m/',
      materials,
      'terrain-map@2x-rd.png',
      { width: 16, height: 10 },
      Promise.resolve(['astc4x4'] as const),
    );
    expect(fetch.mock.calls[0]?.[0]).toBe('/m/rd.astc4x4.hdtc');
    expect(got?.uvScale).toEqual([1, 10 / 12]);
    got?.texture.dispose();
  });

  it('keeps the PNG when the copy does not hold the composite', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => blocks(16, 8) }));
    const short = {
      version: 1 as const,
      terrainMapCompressed: { 't.png': [{ file: 't.hdtc', format: 'astc4x4' as const, width: 16, height: 8 }] },
    };
    expect(await loadTerrainBlockVariant('/m', short, 't.png', { width: 16, height: 10 }, ['astc4x4'])).toBeNull();
  });
});
