/** Intervals within this share of a candidate period count as one refresh apart (rAF timestamps jitter). */
const PERIOD_SPREAD = 0.25;

export interface RefreshEstimateOptions {
  /** Fewest intervals the estimate needs. Default 16. */
  minSamples?: number;
  /** Share of the intervals that must lie one candidate period apart. Default 0.15. */
  minShare?: number;
}

/**
 * The display period behind a run of animation-frame intervals, or null when the run does not show one clearly.
 *
 * Callbacks come one refresh apart, or a whole number of refreshes apart when the page missed some, and their
 * timestamps jitter both ways: on this project's 165 Hz display single intervals range from about 4.8 to 7.5 ms,
 * and per-second means of 172 to 192 Hz were logged. Neither the shortest interval nor the shortest cluster is the
 * period, both lie low. The candidates are the median interval and its half and third (a busy page whose median
 * callback comes two or three refreshes apart); the shortest candidate that at least `minShare` of the intervals lie
 * within 25 % of is taken, and the estimate is the median of those intervals within 12.5 % of their own median.
 */
export function estimateRefreshMs(intervals: readonly number[], options: RefreshEstimateOptions = {}): number | null {
  const valid = intervals.filter((interval) => interval > 1 && interval < 100).sort((a, b) => a - b);
  const minSamples = Math.max(2, options.minSamples ?? 16);
  if (valid.length < minSamples) return null;
  const needed = Math.max(2, Math.ceil(valid.length * (options.minShare ?? 0.15)));
  const median = middle(valid);
  for (const divisor of [3, 2, 1]) {
    const candidate = median / divisor;
    const near = valid.filter((interval) => Math.abs(interval - candidate) <= candidate * PERIOD_SPREAD);
    if (near.length < needed) continue;
    // A second, narrower pass around the first median drops what jitter put at the edge (stray 4.8 ms callbacks).
    const first = middle(near);
    const close = near.filter((interval) => Math.abs(interval - first) <= first * PERIOD_SPREAD * 0.5);
    return close.length >= needed ? middle(close) : first;
  }
  return null;
}

function middle(sorted: readonly number[]): number {
  const at = (sorted.length - 1) / 2;
  return (sorted[Math.floor(at)]! + sorted[Math.ceil(at)]!) / 2;
}

/** Display rates in use (Hz), including the NTSC-style 1000/1001 variants and ProMotion's 47.95. */
const STANDARD_RATES = [
  23.976, 24, 25, 29.97, 30, 47.952, 48, 50, 59.94, 60, 72, 75, 85, 90, 100, 119.88, 120, 144, 165, 240, 360,
];

/** The period of the standard rate within 1 % of `periodMs`, else `periodMs` itself (an unusual display mode). */
export function snapRefreshMs(periodMs: number): number {
  const hz = 1000 / periodMs;
  let best: number | null = null;
  for (const rate of STANDARD_RATES)
    if (Math.abs(rate - hz) <= hz * 0.01 && (best === null || Math.abs(rate - hz) < Math.abs(best - hz))) best = rate;
  return best === null ? periodMs : 1000 / best;
}
