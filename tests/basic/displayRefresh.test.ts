import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDisplayRefresh, type DisplayRefreshSnapshot } from '../../src/graphics/displayRefresh';
import { estimateRefreshMs, snapRefreshMs } from '../../src/graphics/refreshEstimate';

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
    fire(type: string) {
      listeners.get(type)?.();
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
    // Focus (the window is now on a 144 Hz display): a focused measurement replaces the provisional one.
    page.focus(true);
    page.frames(80, () => 1000 / 144);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.measuredFocused).toBe(true);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(144, 6);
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
    expect(refresh.snapshot().refreshHz).toBeCloseTo(165, 0);
    refresh.dispose();
  });

  it('follows the window to another display during a busy match: full screen on 165 Hz after measuring 120 Hz', () => {
    const page = fakePage(true);
    const seen: DisplayRefreshSnapshot[] = [];
    const refresh = startDisplayRefresh((sample) => seen.push(sample));
    page.frames(70, () => 1000 / 120.48);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    // Moved and sent full screen: a busy match drops every other callback after a drawn frame.
    page.fire('fullscreenchange');
    const busy = (i: number) => (i % 3 === 2 ? 2 * HZ165 : HZ165 + (i % 2 ? 0.1 : -0.1));
    page.frames(200, busy);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(165, 6);
    expect(seen.at(-1)!.refreshHz).toBeCloseTo(165, 6);
    refresh.dispose();
  });

  it('notices a faster display without any event, but never takes missed refreshes for a slower one', () => {
    const page = fakePage(true);
    const refresh = startDisplayRefresh();
    page.frames(70, () => 1000 / 120);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    // Every other refresh missed on the same display: kept.
    page.frames(300, () => 2000 / 120);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    // Callbacks a 165 Hz period apart cannot come from a 120 Hz display.
    page.frames(300, (i) => (i % 3 === 2 ? 2 * HZ165 : HZ165));
    expect(refresh.snapshot().refreshHz).toBeCloseTo(165, 6);
    expect(refresh.snapshot().measurements).toBe(2);
    refresh.dispose();
  });
});

describe('a heavy scene first (stress2 600-unit clash)', () => {
  it('never takes a steady loaded cadence as the display, and takes the display once the load drops', () => {
    const page = fakePage(true);
    const seen: DisplayRefreshSnapshot[] = [];
    const refresh = startDisplayRefresh((sample) => seen.push(sample));
    // 120 Hz panel, every callback three or four refreshes apart for ten seconds (39.8 / 34.8 Hz in stress2 r2/r3).
    page.frames(400, (i) => (i % 9 === 4 ? 4000 / 120 : 3000 / 120) + (i % 2 ? 0.2 : -0.2));
    page.frames(400, () => 4000 / 120);
    expect(refresh.snapshot().refreshMs).toBeNull();
    expect(seen).toHaveLength(0);
    page.frames(140, () => 1000 / 120);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    refresh.dispose();
  });

  it('replaces a loaded 60 by the faster display and never goes back below it on the same display', () => {
    const page = fakePage(true);
    const refresh = startDisplayRefresh();
    page.frames(70, () => 2000 / 120);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(60, 6);
    page.frames(140, () => 1000 / 120);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    // Focus lost and back: a measurement during a fight at two refreshes per callback is not taken.
    page.focus(false);
    page.focus(true);
    page.frames(400, () => 2000 / 120);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    refresh.dispose();
  });
});

describe('the fastest clean cadence over time', () => {
  it('replaces a reference read low under load by a faster clean window, never by a slower one', () => {
    const page = fakePage(true);
    const refresh = startDisplayRefresh();
    page.frames(70, () => 1000 / 115.61);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(115.61, 2);
    page.frames(140, () => 1000 / 120.2);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    page.frames(140, () => 1000 / 117);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    // A faster but unusual cadence (jitter read as 125 Hz) does not replace a standard rate.
    page.frames(140, () => 1000 / 125);
    expect(refresh.snapshot().refreshHz).toBeCloseTo(120, 6);
    refresh.dispose();
  });
});

describe('standard display rates', () => {
  it('snaps a measured period to a standard rate within 1 % and keeps an unusual one', () => {
    expect(1000 / snapRefreshMs(1000 / 165.29)).toBeCloseTo(165, 6);
    expect(1000 / snapRefreshMs(1000 / 120.48)).toBeCloseTo(120, 6);
    expect(1000 / snapRefreshMs(1000 / 47.95)).toBeCloseTo(47.952, 6);
    expect(snapRefreshMs(1000 / 133)).toBeCloseTo(1000 / 133, 9);
  });
});
