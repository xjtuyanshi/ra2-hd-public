/** Intervals a cluster may differ from its centre by and still count as the same display period. */
const CLUSTER_SPREAD = 0.06;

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
 * interval value that a real share of the intervals cluster around (within 6 %), and the estimate is that
 * cluster's median. Stray short intervals are too few to form a cluster; missed refreshes form clusters at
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
    const limit = valid[start]! * (1 + 2 * CLUSTER_SPREAD);
    if (end < start) end = start;
    while (end + 1 < valid.length && valid[end + 1]! <= limit) end++;
    const count = end - start + 1;
    if (count >= needed) {
      const middle = start + (count - 1) / 2;
      return (valid[Math.floor(middle)]! + valid[Math.ceil(middle)]!) / 2;
    }
  }
  return null;
}
