import { describe, expect, it, vi } from 'vitest';
import { formatBlockHeight, installBandedWriteTexture, writeBands } from '../src/writeTextureBands';

describe('large texture writes in bands (mem5 round 3)', () => {
  it('block heights', () => {
    expect(formatBlockHeight('astc-4x4-unorm-srgb')).toBe(4);
    expect(formatBlockHeight('astc-6x6-unorm')).toBe(6);
    expect(formatBlockHeight('bc4-r-unorm')).toBe(4);
    expect(formatBlockHeight('rgba8unorm')).toBe(1);
  });
  it('bands cover the rows exactly once, block-aligned, at the right source offsets', () => {
    // 8612 rows of ASTC 4x4 at 14400 wide: 3600 blocks x 16 B = 57,600 B per block row.
    const bands = writeBands(8612, 4, 57600, 0, 8 * 1048576);
    expect(bands.reduce((s, b) => s + b.height, 0)).toBe(8612);
    expect(bands.every((b) => b.y % 4 === 0 && b.offset === (b.y / 4) * 57600)).toBe(true);
    expect(Math.max(...bands.map((b) => b.blockRows * 57600))).toBeLessThanOrEqual(8 * 1048576);
    // A last band of a partial block (height not a block multiple) keeps the texture's own height.
    expect(writeBands(10, 4, 100, 0, 200).map((b) => b.height)).toEqual([8, 2]);
  });
  it('passes small and layered writes through and splits large 2D ones', () => {
    const calls: unknown[][] = [];
    const queue = { writeTexture: vi.fn((...a: unknown[]) => calls.push(a)) };
    const restore = installBandedWriteTexture(queue as never, 1000);
    const tex = { format: 'astc-4x4-unorm' };
    queue.writeTexture(
      { texture: tex, mipLevel: 2 } as never,
      new Uint8Array(500),
      { bytesPerRow: 50 },
      { width: 8, height: 40 },
    );
    expect(calls).toHaveLength(1);
    queue.writeTexture(
      { texture: tex, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } } as never,
      new Uint8Array(4000),
      { offset: 0, bytesPerRow: 100 },
      { width: 100, height: 160 },
    );
    // 40 block rows of 100 B, 10 per band -> 4 bands.
    expect(calls).toHaveLength(5);
    expect(calls[4]).toEqual([
      { texture: tex, mipLevel: 0, origin: { x: 0, y: 120, z: 0 } },
      expect.any(Uint8Array),
      { offset: 3000, bytesPerRow: 100, rowsPerImage: 10 },
      { width: 100, height: 40, depthOrArrayLayers: 1 },
    ]);
    queue.writeTexture(
      { texture: tex } as never,
      new Uint8Array(4000),
      { bytesPerRow: 100 },
      { width: 100, height: 40, depthOrArrayLayers: 8 },
    );
    expect(calls).toHaveLength(6);
    restore();
  });
});
