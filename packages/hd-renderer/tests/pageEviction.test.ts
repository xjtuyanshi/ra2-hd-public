import { describe, expect, it } from 'vitest';
import { PAGE_EVICTION_16GB, pagesToEvict, parsePageEviction } from '../src/live/pageEviction';

const MiB = 1048576;

describe('HD page eviction (mem5 round 2)', () => {
  it('parses the setting', () => {
    expect(parsePageEviction(null)).toBeNull();
    expect(parsePageEviction('off')).toBeNull();
    expect(parsePageEviction('16gb')).toEqual(PAGE_EVICTION_16GB);
    expect(parsePageEviction('90:1024')).toEqual({ idleSeconds: 90, budgetMiB: 1024 });
    expect(parsePageEviction('90-1024')).toEqual({ idleSeconds: 90, budgetMiB: 1024 });
    expect(parsePageEviction('fast')).toBeNull();
  });
  it('drops nothing within budget', () => {
    const held = new Map([
      [1, 600 * MiB],
      [2, 600 * MiB],
    ]);
    expect(pagesToEvict(held, new Map(), 1e9, { idleSeconds: 60, budgetMiB: 2048 }, () => false)).toEqual([]);
  });
  it('over budget: least recently drawn idle pages first, until the rest fits; never recent or pinned ones', () => {
    const held = new Map([
      [1, 800 * MiB],
      [2, 800 * MiB],
      [3, 800 * MiB],
      [4, 800 * MiB],
      [5, 800 * MiB],
    ]);
    const now = 1_000_000;
    const lastDrawn = new Map([
      [1, now - 300_000],
      [2, now - 500_000],
      [3, now - 10_000], // drawn 10 s ago: stays
      [4, now - 400_000],
      // 5 never drawn (preloaded ahead): pinned below
    ]);
    const settings = { idleSeconds: 120, budgetMiB: 2048 };
    // 4000 MiB held, budget 2048: three pages must go, oldest first: 2 (500 s), 4 (400 s), 1 (300 s).
    expect(pagesToEvict(held, lastDrawn, now, settings, (p) => p === 5)).toEqual([2, 4, 1]);
  });
});
