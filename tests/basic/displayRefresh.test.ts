import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDisplayRefresh, type DisplayRefreshSnapshot } from '../../src/graphics/displayRefresh';
import { estimateRefreshMs } from '../../src/graphics/refreshEstimate';

const HZ165 = 1000 / 165;

describe('display period from animation-frame intervals', () => {
  it('finds the period through jitter, lost callbacks and stray short intervals', () => {
    const jittered = Array.from({ length: 32 }, (_, i) => HZ165 + (i % 2 ? 0.2 : -0.2));
    expect(estimateRefreshMs(jittered)).toBeCloseTo(HZ165, 1);
    // An unfocused page: a few 4.8 ms strays and some missed refreshes do not move the period.
    const noisy = [...jittered.slice(0, 20), 4.8, 4.9, 4.7, 12.1, 12.2, 18.2, 12.1, 12.0, 24.3, 12.1, 12.2, 12.1];
    expect(Math.min(...noisy)).toBeLessThan(5);
    expect(estimateRefreshMs(noisy)).toBeCloseTo(HZ165, 1);
  });

  it('answers null without enough intervals or without a clear period', () => {
    expect(estimateRefreshMs([HZ165, HZ165, HZ165])).toBeNull();
    const scattered = Array.from({ length: 32 }, (_, i) => 4 + i * 1.7);
    expect(estimateRefreshMs(scattered)).toBeNull();
    expect(estimateRefreshMs(Array(32).fill(4000))).toBeNull();
  });
});

/** A page whose animation frames, visibility and focus the test drives. */
function fakePage(focused: boolean) {
  const listeners = new Map<string, () => void>();
  let callback: ((at: number) => void) | null = null;
  const state = { focused, hidden: false };
  vi.stubGlobal('document', {
    get hidden() {
      return state.hidden;
    },
    hasFocus: () => state.focused,
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  });
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  });
  vi.stubGlobal('requestAnimationFrame', (next: (at: number) => void) => {
    callback = next;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    callback = null;
  });
  let at = 1000;
  return {
    frames(count: number, interval: (i: number) => number) {
      for (let i = 0; i < count; i++) callback?.((at += interval(i)));
    },
    focus(value: boolean) {
      state.focused = value;
      listeners.get(value ? 'focus' : 'blur')?.();
    },
    listeners,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('startup display reference', () => {
  it('measures a visible page that never had focus, then measures again when focus arrives', () => {
    const page = fakePage(false);
    const seen: DisplayRefreshSnapshot[] = [];
    const refresh = startDisplayRefresh((sample) => seen.push(sample));
    // Unfocused cadence with jitter (and a few strays) still shows 165 Hz.
    page.frames(80, (i) => (i % 17 === 5 ? 4.8 : HZ165 + (i % 2 ? 0.25 : -0.25)));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.refreshHz).toBeCloseTo(165, 0);
    expect(seen[0]!.measuredFocused).toBe(false);
    // Focus: a second, focused measurement replaces the provisional one.
    page.focus(true);
    page.frames(80, () => 1000 / 164);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.measuredFocused).toBe(true);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(164, 1);
    // A focused reference is kept: later busy frames do not change it.
    page.frames(200, () => 2 * HZ165);
    expect(seen).toHaveLength(2);
    refresh.dispose();
    expect(page.listeners.size).toBe(0);
  });

  it('does not take a reference from loading frames without a clear period', () => {
    const page = fakePage(true);
    const refresh = startDisplayRefresh();
    page.frames(200, (i) => [6, 13, 21, 9, 30, 17, 4.5, 26][i % 8]!);
    expect(refresh.snapshot().refreshMs).toBeNull();
    // Retried continuously: once the page settles, the period is taken.
    page.frames(70, () => HZ165);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(165, 1);
    refresh.dispose();
  });
});
