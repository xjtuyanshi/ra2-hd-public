import { afterEach, describe, expect, it, vi } from 'vitest';
import { PNG_GREY_TOLERANCE, hdGreyTolerance } from '../src/ra2/sprites';
import { loadHdAtlas } from '../src/ra2/cache';

/** A complete-chain HDTC file of 4x4 blocks of `bytes` bytes, `size` texels square. */
function blocks(size: number, bytes: number) {
  const count = 1 + Math.floor(Math.log2(size));
  const sizes = Array.from({ length: count }, (_, l) => Math.ceil(Math.max(1, size >> l) / 4) ** 2 * bytes);
  const buffer = new ArrayBuffer(20 + sizes.reduce((sum, n) => sum + 4 + n, 0));
  const view = new DataView(buffer);
  [0x43544448, 1, size, size, count].forEach((v, i) => view.setUint32(i * 4, v, true));
  let offset = 20;
  for (const n of sizes) {
    view.setUint32(offset, n, true);
    offset += 4 + n;
  }
  return buffer;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('grey-encoded house paint test of HD pages', () => {
  it('is exact unless the pair holds a recorded tolerance', () => {
    expect(hdGreyTolerance({})).toBe(PNG_GREY_TOLERANCE);
    expect(hdGreyTolerance({ greyTolerance: 6 / 255 })).toBe(6 / 255);
  });

  it('takes the recorded tolerance only with the compressed colour page, BC4 paint included', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({ ok: true, arrayBuffer: async () => blocks(8, url.includes('paint') ? 8 : 16) })),
    );
    const ref = {
      file: 'p.png',
      remap: 'p-paint.png',
      scale: 2,
      width: 8,
      height: 8,
      greyTolerance: 2,
      compressed: {
        color: [{ file: 'p.hdtc', format: 'astc4x4' as const }],
        remap: [{ file: 'p-paint.hdtc', format: 'bc4' as const }],
      },
    };
    const upload = Object.assign(vi.fn(), { formats: ['astc4x4', 'bc4'] as const });
    const hd = await loadHdAtlas('/lib', ref, upload);
    expect(hd.greyTolerance).toBe(2);
    expect((hd.remap as { isCompressedTexture?: boolean }).isCompressedTexture).toBe(true);
    hd.color.dispose();
    hd.remap.dispose();
  });

  it('loads the grey mask with the compressed colour page, and takes the PNG when the mask fails', async () => {
    const ref = {
      file: 'p.png',
      remap: 'p-paint.png',
      scale: 2,
      width: 8,
      height: 8,
      compressed: {
        color: [{ file: 'p.hdtc', format: 'astc4x4' as const }],
        greyMask: [{ file: 'p-grey.hdtc', format: 'bc4' as const }],
      },
    };
    const upload = Object.assign(vi.fn(), { formats: ['astc4x4', 'bc4'] as const });
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('.png')
        ? new Response(new Uint8Array([1]))
        : ({ ok: true, arrayBuffer: async () => blocks(8, url.includes('grey') ? 8 : 16) } as unknown as Response),
    );
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('createImageBitmap', async () => ({ width: 8, height: 8, close: vi.fn() }));
    const hd = await loadHdAtlas('/lib', ref, upload);
    expect((hd.color as { isCompressedTexture?: boolean }).isCompressedTexture).toBe(true);
    expect((hd.greyMask as { isCompressedTexture?: boolean } | undefined)?.isCompressedTexture).toBe(true);
    // The mask fails: the colour comes from the PNG and no mask is attached.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetch.mockImplementation(async (url: string) =>
      url.includes('grey')
        ? new Response('missing', { status: 404 })
        : url.endsWith('.png')
          ? new Response(new Uint8Array([1]))
          : ({ ok: true, arrayBuffer: async () => blocks(8, 16) } as unknown as Response),
    );
    const png = await loadHdAtlas('/lib', ref, upload);
    expect((png.color as { isCompressedTexture?: boolean }).isCompressedTexture).not.toBe(true);
    expect(png.greyMask).toBeUndefined();
    expect(fetch.mock.calls.map(([url]) => url)).toContain('/lib/p.png');
  });
});
