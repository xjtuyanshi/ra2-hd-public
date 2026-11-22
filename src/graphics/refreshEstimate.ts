/** A cluster spans intervals from its shortest up to this factor of it (timer rounding: 8 and 9 ms at 120 Hz). */
const CLUSTER_SPAN = 1.13;

export interface RefreshEstimateOptions {
  /** Fewest intervals the estimate needs. Default 16. */
  minSamples?: number;
  /** Share of the intervals that must fall in the chosen period's cluster. Default 0.15. */
  minShare?: number;
}

/**
 * The display period behind a run of animation-frame intervals, or null when the run does not show one clearly.
 *
 * Callbacks come one refresh apart, or a whole number of refreshes apart when the page missed some, plus timer
 * jitter; an unfocused or loading page also delivers stray short intervals (4.8 ms on a 165 Hz display). The
 * shortest interval is therefore not the period: it is whatever jitter produced. The period is the shortest
 * interval value that a real share of the intervals cluster above (up to 13 % longer), and the estimate is that
 * cluster's mean (callbacks of a clock rounded to whole milliseconds, 8, 8, 9, average to the 8.33 ms period). Stray short intervals are too few to form a cluster; missed refreshes form clusters at
 * multiples, which lie above the period's own cluster as long as some callbacks still come one refresh apart.
 */
export function estimateRefreshMs(intervals: readonly number[], options: RefreshEstimateOptions = {}): number | null {
  const valid = intervals.filter((interval) => interval > 1 && interval < 100).sort((a, b) => a - b);
  const minSamples = Math.max(2, options.minSamples ?? 16);
  if (valid.length < minSamples) return null;
  const needed = Math.max(2, Math.ceil(valid.length * (options.minShare ?? 0.15)));
  let end = 0;
  for (let start = 0; start < valid.length; start++) {
    // The cluster of values within the spread of this one, upwards (the list is sorted).
    const limit = valid[start]! * CLUSTER_SPAN;
    if (end < start) end = start;
    while (end + 1 < valid.length && valid[end + 1]! <= limit) end++;
    const count = end - start + 1;
    if (count >= needed) {
      let sum = 0;
      for (let i = start; i <= end; i++) sum += valid[i]!;
      return sum / count;
    }
  }
  return null;
}
