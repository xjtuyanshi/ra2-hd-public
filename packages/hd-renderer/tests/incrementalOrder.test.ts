import { describe, expect, it } from 'vitest';
import { IncrementalOrder } from '../src/incrementalOrder';

describe('incremental stable order', () => {
  it('matches a fresh stable sort through pooled mutations, ties, replacement and occupancy changes', () => {
    const compare = (a: { key: number }, b: { key: number }) => a.key - b.key;
    const order = new IncrementalOrder(compare);
    const out: { key: number }[] = [];
    let seed = 12345;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % 101;
    let values = Array.from({ length: 128 }, () => ({ key: random() }));
    for (let frame = 0; frame < 300; frame++) {
      if (frame % 11 === 0) values = Array.from({ length: random() }, () => ({ key: random() }));
      for (const value of values) if (random() < 30) value.key = random() % 8;
      if (frame % 7 === 0) values.reverse();
      order.write(values, out);
      const expected = values.slice().sort(compare);
      expect(out.length).toBe(expected.length);
      for (let i = 0; i < out.length; i++) expect(out[i]).toBe(expected[i]);
    }
  });

  it('does linear work for unchanged order and bounds repair on a reversed population', () => {
    let calls = 0;
    const order = new IncrementalOrder<number>((a, b) => {
      calls++;
      return a - b;
    });
    const values = Array.from({ length: 600 }, (_, i) => i);
    const out: number[] = [];
    order.write(values, out);
    calls = 0;
    order.write(values, out);
    expect(calls).toBe(599);
    values.reverse();
    calls = 0;
    order.write(values, out);
    expect(out).toEqual(values.slice().sort((a, b) => a - b));
    expect(calls).toBeLessThan(600 * 20);
    values.fill(1);
    order.write(values, out);
    expect(out).toEqual(values);
  });
});
