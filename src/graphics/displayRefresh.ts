import { estimateRefreshMs } from './refreshEstimate';

/** Callback intervals one measurement looks at. */
const MEASURE_WINDOW = 64;
/** Share of them that must sit one display period apart: loading and lost callbacks must not set the reference. */
const MEASURE_SHARE = 0.75;

export interface DisplayRefreshSnapshot {
  /** Startup rAF cadence, not a physical display-mode or scan-out measurement. */
  refreshHz: number | null;
  refreshMs: number | null;
  measuredAtMs: number | null;
  samples: number;
  callbacks: number;
  visibleMs: number;
  focusedMs: number;
  /** Whether the reference was measured while the page had focus (null before one). */
  measuredFocused: boolean | null;
}

/**
 * Measure before gameplay can slow the page, then retain that reference: a later missed refresh must not be
 * mistaken for a slower display. The page owns this observer and disposes it with its animation-frame lifecycle.
 *
 * A visible page is measured whether or not it has focus: a page that starts in the background (opened behind
 * another window, a launcher that does not raise it) kept no reference at all before, and its pacer then judged the
 * display from jitter (2026-11-21: 55 frames a second on a 165 Hz display). A reference taken without focus is
 * provisional: the first focus measures again and the focused value replaces it (`measured` is called once more).
 * Each window of intervals must show one clear period (`estimateRefreshMs`), never the shortest interval seen.
 */
export function startDisplayRefresh(measured?: (sample: DisplayRefreshSnapshot) => void) {
  const intervals: number[] = [];
  let refreshMs: number | null = null;
  let measuredAtMs: number | null = null;
  let measuredFocused: boolean | null = null;
  let callbacks = 0;
  let visibleMs = 0;
  let focusedMs = 0;
  let visible = !document.hidden;
  let focused = document.hasFocus();
  let accountedAt = performance.now();
  let lastFrame: number | null = null;
  let raf = 0;
  let disposed = false;
  const account = () => {
    const now = performance.now();
    const elapsed = Math.max(0, now - accountedAt);
    if (visible) visibleMs += elapsed;
    if (visible && focused) focusedMs += elapsed;
    accountedAt = now;
  };
  const snapshot = (): DisplayRefreshSnapshot => {
    if (!disposed) account();
    return {
      refreshHz: refreshMs === null ? null : 1000 / refreshMs,
      refreshMs,
      measuredAtMs,
      samples: intervals.length,
      callbacks,
      visibleMs,
      focusedMs,
      measuredFocused,
    };
  };
  const stateChanged = () => {
    account();
    visible = !document.hidden;
    focused = document.hasFocus();
    lastFrame = null;
    // A window must not mix states; a provisional reference is measured again once focus arrives.
    intervals.length = 0;
  };
  const measuring = () => visible && (refreshMs === null || (measuredFocused === false && focused));
  const frame = (at: number) => {
    if (disposed) return;
    account();
    if (visible) callbacks++;
    const active = measuring();
    if (active) {
      const interval = lastFrame === null ? 0 : at - lastFrame;
      if (interval > 1 && interval < 100) {
        intervals.push(interval);
        if (intervals.length > MEASURE_WINDOW) intervals.shift();
        if (intervals.length === MEASURE_WINDOW) {
          const period = estimateRefreshMs(intervals, { minSamples: MEASURE_WINDOW, minShare: MEASURE_SHARE });
          if (period !== null) {
            refreshMs = period;
            measuredAtMs = performance.now();
            measuredFocused = focused;
            intervals.length = 0;
            measured?.(snapshot());
          }
        }
      }
    }
    lastFrame = active ? at : null;
    if (!disposed) raf = requestAnimationFrame(frame);
  };
  document.addEventListener('visibilitychange', stateChanged);
  window.addEventListener('focus', stateChanged);
  window.addEventListener('blur', stateChanged);
  raf = requestAnimationFrame(frame);
  return {
    snapshot,
    dispose() {
      if (disposed) return;
      account();
      disposed = true;
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', stateChanged);
      window.removeEventListener('focus', stateChanged);
      window.removeEventListener('blur', stateChanged);
    },
  };
}
