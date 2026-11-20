import { afterEach, describe, expect, it, vi } from 'vitest';
import { EffectArt } from '../src/live/effectArt';
import { addPalette, readPalettePng, type Ra2Cache } from '../src/ra2/cache';

vi.mock('../src/ra2/cache', async (original) => ({
  ...(await original<typeof import('../src/ra2/cache')>()),
  addPalette: vi.fn(() => true),
  readPalettePng: vi.fn(async () => new Uint8Array(768)),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('projectile default converter palette', () => {
  it('loads the advertised native PALETTE.PAL row separately from ANIM.PAL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ palettes: { anim: 'anim.png', palette: 'native-default.png' } }),
      })),
    );
    const cache = {} as Ra2Cache;
    await new EffectArt('/effects', cache, 'temperate', true).load();
    expect(readPalettePng).toHaveBeenCalledWith('/effects/native-default.png');
    expect(addPalette).toHaveBeenCalledWith(cache, 'fx:palette', expect.any(Uint8Array));
    expect(addPalette).toHaveBeenCalledWith(cache, 'fx:anim', expect.any(Uint8Array));
  });
  it('retains legacy animation-only sidecars without inventing a default palette', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ palettes: { anim: 'anim.png' } }) })),
    );
    const source = new EffectArt('/effects', {} as Ra2Cache, 'temperate', true);
    await source.load();
    expect(source.ready).toBe(true);
    expect(readPalettePng).toHaveBeenCalledExactlyOnceWith('/effects/anim.png');
    expect(addPalette).toHaveBeenCalledTimes(1);
  });
});
