import { describe, expect, it } from 'vitest';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import { readYrLineTrails, YR_LINE_TRAILS as G } from '../../src/games/yr/lineTrailReader';

function fixture(head = 31) {
  const bytes = new Uint8Array(0x1000000),
    data = new DataView(bytes.buffer);
  const id = 0xc00000,
    items = 0xc01000;
  const word = (at: number, value: number) => data.setInt32(at, value, true);
  word(G.array + 4, items);
  word(G.array + 8, 1);
  word(G.array + 0x10, 1);
  word(items, id);
  bytes.set([216, 216, 255], id);
  word(id + 4, 0xc02000);
  word(id + 8, 16);
  word(id + 0xc, head);
  const point = (index: number, x: number, intensity: number) => {
    const at = id + 0x10 + index * 16;
    word(at, x);
    word(at + 4, 2048);
    word(at + 8, 300);
    word(at + 12, intensity);
  };
  point(head, 3000, 239);
  point((head + 1) % 32, 2950, 223);
  point((head + 2) % 32, 2900, 0);
  return { bytes, id, word, point, read: () => readYrLineTrails(createByteViewAccessor(bytes)) };
}
describe('YR native LineTrail ring', () => {
  it('reads the newest-to-oldest wrapped ring and native intensity without mutating or guessing time', () => {
    const f = fixture();
    const before = f.bytes.slice();
    expect(f.read()).toEqual([
      {
        id: f.id,
        ownerId: 0xc02000,
        color: [216, 216, 255],
        segments: [
          { source: { x: 3000, y: 2048, z: 300 }, target: { x: 2950, y: 2048, z: 300 }, intensity: 239 },
          { source: { x: 2950, y: 2048, z: 300 }, target: { x: 2900, y: 2048, z: 300 }, intensity: 223 },
        ],
      },
    ]);
    expect(f.bytes.every((value, index) => value === before[index])).toBe(true);
    f.word(f.id + 4, 0);
    expect(f.read()[0]!.ownerId).toBe(0); // Tail survives the missile's removal.
    f.point(31, 3000, 0);
    expect(f.read()).toEqual([]);
  });
  it('never joins the first live point to the native empty-coordinate sentinel', () => {
    const f = fixture(31);
    f.point(0, 0, 0);
    f.word(f.id + 0x10 + 4, 0);
    f.word(f.id + 0x10 + 8, 0);
    expect(f.read()).toEqual([]);
  });

  it('rejects torn heads, invalid brightness, coordinates and duplicate pointers', () => {
    const f = fixture(0);
    f.word(f.id + 0xc, 32);
    expect(f.read()).toEqual([]);
    f.word(f.id + 0xc, 0);
    f.point(0, 3000, 256);
    expect(f.read()).toEqual([]);
    f.point(0, 0x7fffffff, 239);
    expect(f.read()).toEqual([]);
    f.point(0, 3000, 239);
    f.word(G.array + 8, 2);
    f.word(G.array + 0x10, 2);
    f.word(0xc01004, f.id);
    expect(f.read()).toHaveLength(1);
  });
});
