import { describe, expect, it } from 'vitest';
import { DataTexture, RedFormat, UnsignedByteType } from 'three/webgpu';
import { releaseCpuBytes } from '../src/ra2/cache';

const mask = () => new DataTexture(new Uint8Array(16), 4, 4, RedFormat, UnsignedByteType);
const data = (t: DataTexture) => (t.image as { data: unknown }).data;

describe('terrain CPU bytes after upload (mem5 round 2)', () => {
  it('a field drops its bytes after its upload and keeps its size', () => {
    const t = mask();
    releaseCpuBytes(t);
    expect(data(t)).not.toBeNull();
    t.onUpdate?.(t);
    expect(data(t)).toBeNull();
    expect([t.image.width, t.image.height]).toEqual([4, 4]);
    expect(t.onUpdate).toBeNull();
  });
  it('the water mask waits for both its upload and the terrain build read, in either order', () => {
    const a = mask();
    const readA = releaseCpuBytes(a, true);
    a.onUpdate?.(a);
    expect(data(a)).not.toBeNull();
    readA();
    expect(data(a)).toBeNull();
    const b = mask();
    const readB = releaseCpuBytes(b, true);
    readB();
    expect(data(b)).not.toBeNull();
    b.onUpdate?.(b);
    expect(data(b)).toBeNull();
  });
});
