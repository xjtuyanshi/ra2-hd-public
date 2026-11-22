import { describe, expect, it } from 'vitest';
import {
  FrameRing,
  HUD_LOG_MS,
  frameStats,
  hudIsRed,
  hudSummary,
  percentile,
  presentationSizes,
  refreshHz,
  type HudRecord,
} from '../../src/ui/pages/game/hdHud';

/** Frames at a fixed rate ending at `end`, the way the page's presented-frame callbacks arrive. */
function steady(ring: FrameRing, intervalMs: number, from: number, to: number) {
  for (let t = from; t <= to; t += intervalMs) ring.push(t);
}

describe('frame statistics of the readout', () => {
  it('measures the frames presented in the last second and the gap percentiles', () => {
    const ring = new FrameRing();
    steady(ring, 1000 / 60, 0, 10000);
    const stats = frameStats(ring, 10000, 1000);
    expect(stats.fps).toBeGreaterThan(59);
    expect(stats.fps).toBeLessThanOrEqual(61);
    expect(stats.max).toBeCloseTo(16.67, 1);
    expect(stats.p99).toBeCloseTo(16.67, 1);
    expect(stats.lowFps).toBeCloseTo(60, 0);
    expect(stats.over50).toBe(0);
  });

  it('takes the 1 % low from the 99th-percentile gap and counts stalls', () => {
    const ring = new FrameRing();
    // 99 frames of 10 ms, then one 120 ms hitch, then 99 more: 199 gaps, one of them over 100 ms.
    let t = 0;
    for (let i = 0; i < 100; i++) ring.push((t += 10));
    ring.push((t += 120));
    for (let i = 0; i < 99; i++) ring.push((t += 10));
    const stats = frameStats(ring, t, 10000);
    expect(stats.count).toBe(199);
    expect(stats.max).toBe(120);
    expect(stats.over50).toBe(1);
    expect(stats.over100).toBe(1);
    // 199 gaps: the 99th percentile (rank 198) is still a 10 ms frame, the worst frame is not the 1 % low.
    expect(stats.p99).toBe(10);
    expect(stats.lowFps).toBe(100);
    // With 50 gaps one hitch is the 99th-percentile rank (ceil(0.99 * 50) = 50).
    const short = new FrameRing();
    let u = 0;
    for (let i = 0; i < 50; i++) short.push((u += 10));
    short.push((u += 120));
    expect(frameStats(short, u, 10000).p99).toBe(120);
    expect(frameStats(short, u, 10000).lowFps).toBeCloseTo(8.33, 2);
  });

  it('ignores frames older than the window and starts no gap across a break', () => {
    const ring = new FrameRing();
    steady(ring, 20, 0, 5000);
    ring.break();
    ring.push(9000);
    ring.push(9020);
    expect(frameStats(ring, 9020, 1000).count).toBe(1);
    expect(frameStats(ring, 9020, 1000).max).toBe(20);
    // The break left no 4000 ms gap between 5000 and 9000: the widest gap is still the 20 ms steady one.
    expect(frameStats(ring, 9020, 5000).max).toBe(20);
    expect(frameStats(new FrameRing(), 1000, 1000)).toMatchObject({ count: 0, fps: 0, p99: null, lowFps: null });
  });

  it('keeps only the newest frames when the ring is full', () => {
    const ring = new FrameRing();
    for (let i = 0; i < 20000; i++) ring.push(i);
    expect(frameStats(ring, 19999, 1_000_000).count).toBe(8192);
  });

  it('uses nearest-rank percentiles', () => {
    const sorted = Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(percentile(sorted, 10, 0.5)).toBe(5);
    expect(percentile(sorted, 10, 0.95)).toBe(10);
    expect(percentile(sorted, 0, 0.5)).toBeNull();
  });
});

describe('display refresh from animation-frame cadence', () => {
  it('reports the fast-end interval as a rate and ignores hitches and the first samples', () => {
    const intervals = new Float64Array(120).fill(1000 / 165);
    intervals[5] = 250;
    intervals[6] = 40;
    expect(refreshHz(intervals, 120)).toBeCloseTo(165, 3);
    expect(refreshHz(new Float64Array(120).fill(1000 / 60), 120)).toBeCloseTo(60, 3);
    expect(refreshHz(new Float64Array(120).fill(1000 / 48), 120)).toBeCloseTo(48, 3);
    expect(refreshHz(intervals, 10)).toBeNull();
    // A loaded page skips refreshes (every third interval doubles): the display is still 165 Hz.
    const loaded = new Float64Array(120).map((_, i) => (1000 / 165) * (i % 3 === 0 ? 2 : 1));
    expect(refreshHz(loaded, 120)).toBeCloseTo(165, 3);
  });
});

describe('red colouring', () => {
  it('is red when more than 15 % under the lower of logic target and refresh', () => {
    expect(hudIsRed(100, 62.5, 165)).toBe(false);
    expect(hudIsRed(55, 62.5, 165)).toBe(false);
    expect(hudIsRed(53.2, 62.5, 165)).toBe(false);
    expect(hudIsRed(53, 62.5, 165)).toBe(true);
    expect(hudIsRed(52, 62.5, 165)).toBe(true);
    expect(hudIsRed(100, 200, 165)).toBe(true);
    expect(hudIsRed(100, null, 60)).toBe(false);
    expect(hudIsRed(40, null, 60)).toBe(true);
    expect(hudIsRed(10, null, null)).toBe(false);
  });
});

describe('one-line summary on quit', () => {
  const record = (over: Partial<HudRecord> = {}): HudRecord => ({
    kind: 'hud',
    time: '2026-11-19T20:00:00.000Z',
    windowMs: HUD_LOG_MS,
    mode: 'HD',
    map: 'x',
    objects: 10,
    logicFps: 62,
    targetFps: 62.5,
    renderFps: 100,
    lowFps: 80,
    p95Ms: 12,
    p99Ms: 14,
    maxMs: 30,
    stalls50: 0,
    stalls100: 0,
    textureMemoryBytes: null,
    refreshHz: 165,
    visible: true,
    ...over,
  });

  it('summarizes averages, the worst window and stall totals', () => {
    const line = hudSummary([record(), record({ renderFps: 80, lowFps: 40, maxMs: 120, stalls50: 2, stalls100: 1 })]);
    expect(line).toContain('render 90 fps avg');
    expect(line).toContain('1%-low 40');
    expect(line).toContain('worst gap 120 ms');
    expect(line).toContain('>50 ms 2');
    expect(line).toContain('>100 ms 1');
    expect(line).toContain('refresh 165 Hz');
    expect(hudSummary([])).toContain('no frames');
  });
});

describe('presentation sizes in the per-second log', () => {
  const win = { innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 2, screen: { width: 1920, height: 1080 } };
  it('reports the HD drawing buffer in device pixels and its density against the covered screen pixels', () => {
    const sizes = presentationSizes({ width: 3504, height: 2160, shown: true, cssWidth: 1752, cssHeight: 1080 }, win);
    expect(sizes.hdCanvas).toEqual({ w: 3504, h: 2160, cssW: 1752, cssH: 1080, density: 1 });
    expect(sizes.screenPx).toEqual({ w: 3840, h: 2160 });
    expect(sizes.windowCss).toEqual({ w: 1920, h: 1080 });
    expect(sizes.dpr).toBe(2);
  });
  it('reports no HD canvas while the HD picture is hidden', () => {
    const sizes = presentationSizes({ width: 3504, height: 2160, shown: false, cssWidth: 0, cssHeight: 0 }, win);
    expect(sizes.hdCanvas).toBeNull();
    expect(presentationSizes(null, win).hdCanvas).toBeNull();
  });
  it('shows a reduced buffer as density below 1', () => {
    const sizes = presentationSizes({ width: 1752, height: 1080, shown: true, cssWidth: 1752, cssHeight: 1080 }, win);
    expect((sizes.hdCanvas as { density: number }).density).toBe(0.5);
  });
});
