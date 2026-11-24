import { loadSpriteMaterialAtlas } from '../src/ra2/spriteMaterials';
import { PageUploader } from '../src/pageUpload';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blockPayloadReleased,
  loadBlockVariant,
  parseBlockTexture,
  refetchBlockPayload,
  supportedBlockFormats,
} from '../src/compressedTexture';
import {
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RED_RGTC1_Format,
  RGBA_BPTC_Format,
  SRGBColorSpace,
  Texture,
} from 'three/webgpu';

function payload(format: 'bc4' | 'bc7' = 'bc7') {
  const block = format === 'bc4' ? 8 : 16;
  const bytes = new ArrayBuffer(20 + 3 * (4 + block));
  const view = new DataView(bytes);
  [0x43544448, 1, 4, 4, 3].forEach((v, i) => view.setUint32(i * 4, v, true));
  for (let i = 0; i < 3; i++) view.setUint32(20 + i * (4 + block), block, true);
  return bytes;
}

/** A 4x4-block file of `width` x `height` texels: the full chain, or level 0 only. */
function blocks(width: number, height: number, levels: 'full' | 'base' = 'full') {
  const count = levels === 'base' ? 1 : 1 + Math.floor(Math.log2(Math.max(width, height)));
  const sizes = Array.from({ length: count }, (_, l) => {
    const w = Math.max(1, width >> l),
      h = Math.max(1, height >> l);
    return Math.ceil(w / 4) * Math.ceil(h / 4) * 16;
  });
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
describe('offline GPU block textures', () => {
  it('falls back to the material PNG when a compressed material has another size', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetch = vi.fn(async (url: string) => new Response(url.endsWith('.hdtc') ? payload() : new Uint8Array([1])));
    vi.stubGlobal('fetch', fetch);
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', async () => ({ width: 8, height: 4, close }));
    const upload = Object.assign(vi.fn(), { formats: ['bc3' as const] });
    const atlas = await loadSpriteMaterialAtlas(
      '/farm/material.png',
      upload,
      [{ file: 'wrong.hdtc', format: 'bc3' }],
      [8, 4],
    );
    expect(fetch.mock.calls.map((call) => call[0])).toEqual(['/farm/wrong.hdtc', '/farm/material.png']);
    expect(atlas?.texture.image.width).toBe(8);
    expect(close).toHaveBeenCalledOnce();
    atlas?.texture.dispose();
  });

  it('never treats a large compressed page as an external-image strip upload', () => {
    const copy = vi.fn();
    const initTexture = vi.fn();
    const backend = {
      device: { queue: { copyExternalImageToTexture: copy } },
      get: () => ({ texture: {} }),
      generateMipmaps: vi.fn(),
    };
    const uploader = new PageUploader({ initTexture, backend });
    const texture = Object.assign(new Texture({ width: 8192, height: 8192 } as HTMLImageElement), {
      isCompressedTexture: true,
    });
    uploader.upload(texture);
    expect(initTexture).toHaveBeenCalledWith(texture);
    expect(uploader.pending).toBe(0);
    expect(copy).not.toHaveBeenCalled();
    uploader.dispose();
    texture.dispose();
  });

  it('validates every mip and retains the exact BC payload without generated mips', () => {
    const bytes = payload('bc4');
    const t = parseBlockTexture(bytes, 'bc4');
    expect(t.format).toBe(RED_RGTC1_Format);
    expect(t.generateMipmaps).toBe(false);
    expect(t.flipY).toBe(false);
    expect(t.mipmaps.map((m) => [m.width, m.height, m.data.byteLength])).toEqual([
      [4, 4, 8],
      [2, 2, 8],
      [1, 1, 8],
    ]);
    expect((t.mipmaps[0]!.data as Uint8Array).buffer).toBe(bytes);
    expect(parseBlockTexture(payload(), 'bc7').format).toBe(RGBA_BPTC_Format);
  });
  it('rejects truncated, trailing, inconsistent and incomplete chains', () => {
    const bytes = payload();
    expect(() => parseBlockTexture(bytes.slice(0, -1), 'bc7')).toThrow();
    expect(() => parseBlockTexture(new ArrayBuffer(bytes.byteLength + 1), 'bc7')).toThrow();
    const v = new DataView(bytes);
    v.setUint32(16, 1, true);
    expect(() => parseBlockTexture(bytes, 'bc7')).toThrow(/mip chain/);
    v.setUint32(16, 3, true);
    v.setUint32(20, 8, true);
    expect(() => parseBlockTexture(bytes, 'bc7')).toThrow(/payload/);
  });
  it('uses the live backend features and keeps unsupported files unfetched', async () => {
    expect(supportedBlockFormats({ device: { features: new Set(['texture-compression-astc']) } })).toEqual([
      'astc4x4',
      'astc6x6',
    ]);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await loadBlockVariant('/farm', [{ file: 'a.hdtc', format: 'bc7' }], [], NoColorSpace)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('tries BC7 first, validates identity and permits original PNG fallback after failure', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => payload() });
    vi.stubGlobal('fetch', fetch);
    const variants = [
      { file: 'a.astc', format: 'astc4x4' as const },
      { file: 'a.bc7', format: 'bc7' as const },
    ];
    const t = await loadBlockVariant('/farm', variants, ['astc4x4', 'bc7'], NoColorSpace, [4, 4]);
    expect(fetch.mock.calls[0]?.[0]).toBe('/farm/a.bc7');
    expect(t?.format).toBe(RGBA_BPTC_Format);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await loadBlockVariant('/farm', variants, ['bc7'], NoColorSpace, [8, 4])).toBeNull();
    expect(await loadBlockVariant('/farm', [{ file: '../bad', format: 'bc7' }], ['bc7'], NoColorSpace)).toBeNull();
    t?.dispose();
  });

  it('takes a level-0-only file only for a loader that samples level 0 alone', async () => {
    expect(() => parseBlockTexture(blocks(8, 8, 'base'), 'astc4x4')).toThrow(/mip chain/);
    const base = parseBlockTexture(blocks(8, 8, 'base'), 'astc4x4', SRGBColorSpace, { baseOnly: true });
    expect(base.mipmaps).toHaveLength(1);
    expect(base.minFilter).toBe(LinearFilter);
    expect(parseBlockTexture(blocks(8, 8), 'astc4x4', SRGBColorSpace, { baseOnly: true }).minFilter).toBe(
      LinearMipmapLinearFilter,
    );
    const fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => blocks(8, 8, 'base') });
    vi.stubGlobal('fetch', fetch);
    const variants = [{ file: 'e.hdtc', format: 'astc4x4' as const, levels: 1 as const }];
    // A mipmapped page never fetches it; the effect page loader does.
    expect(await loadBlockVariant('/fx', variants, ['astc4x4'], SRGBColorSpace, [8, 8])).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const t = await loadBlockVariant('/fx', variants, ['astc4x4'], SRGBColorSpace, [8, 8], undefined, {
      baseOnly: true,
    });
    expect(t?.mipmaps).toHaveLength(1);
    t?.dispose();
  });

  it('takes a variant padded to the block size only for a loader that scales its UVs', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => blocks(8, 12) });
    vi.stubGlobal('fetch', fetch);
    const variants = [{ file: 't.hdtc', format: 'astc4x4' as const, width: 8, height: 12 }];
    expect(await loadBlockVariant('/map', variants, ['astc4x4'], SRGBColorSpace, [8, 10])).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const t = await loadBlockVariant('/map', variants, ['astc4x4'], SRGBColorSpace, [8, 10], undefined, {
      padded: true,
    });
    expect([t?.image.width, t?.image.height]).toEqual([8, 12]);
    t?.dispose();
    // The stored size must be the declared one and hold the whole picture.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const small = [{ file: 't.hdtc', format: 'astc4x4' as const, width: 8, height: 8 }];
    expect(
      await loadBlockVariant('/map', small, ['astc4x4'], SRGBColorSpace, [8, 10], undefined, { padded: true }),
    ).toBeNull();
  });
});

describe('block payload after upload (mem5 round 2)', () => {
  it('keeps only the mip sizes after the upload and fetches the payload again on demand', async () => {
    const fetchMock = vi.fn(async () => new Response(payload('bc7')));
    vi.stubGlobal('fetch', fetchMock);
    const t = (await loadBlockVariant('/farm', [{ file: 'a.hdtc', format: 'bc7' }], ['bc7'], NoColorSpace, [4, 4]))!;
    expect(t.mipmaps.map((m) => m.data.byteLength)).toEqual([16, 16, 16]);
    expect(blockPayloadReleased(t)).toBe(false);
    // The renderer calls onUpdate once both backends have copied the payload.
    t.onUpdate?.(t);
    expect(blockPayloadReleased(t)).toBe(true);
    expect(t.mipmaps.map((m) => [m.data.byteLength, m.width, m.height])).toEqual([
      [0, 4, 4],
      [0, 2, 2],
      [0, 1, 1],
    ]);
    const version = t.version;
    expect(await refetchBlockPayload(t)).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith('/farm/a.hdtc', { signal: undefined });
    expect(t.mipmaps.map((m) => m.data.byteLength)).toEqual([16, 16, 16]);
    expect(t.version).toBeGreaterThan(version);
    // ...and releases it again after that upload.
    t.onUpdate?.(t);
    expect(blockPayloadReleased(t)).toBe(true);
    expect(await refetchBlockPayload(new Texture())).toBe(false);
  });
  it('a payload that changed size is not taken', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(payload('bc7'))),
    );
    const t = (await loadBlockVariant('/farm', [{ file: 'a.hdtc', format: 'bc7' }], ['bc7'], NoColorSpace, [4, 4]))!;
    t.onUpdate?.(t);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(blocks(8, 8))),
    );
    expect(await refetchBlockPayload(t)).toBe(false);
    expect(blockPayloadReleased(t)).toBe(true);
  });
});
