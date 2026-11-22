import { estimateRefreshMs, snapRefreshMs } from './refreshEstimate';

/** Callback intervals one measurement looks at. */
const MEASURE_WINDOW = 64;
/** Share of a clean window that must sit one display period apart: loading and lost callbacks never set it. */
const MEASURE_SHARE = 0.75;
/**
 * A busy page (a running match) drops callbacks after its drawn frames, so fewer of them are one period apart. Such
 * windows count only in agreeing pairs: two in a row at this share whose periods differ by at most AGREE.
 */
const BUSY_SHARE = 0.3;
const AGREE = 0.02;
/** A window whose period is this much shorter than the reference shows a faster display: measure again. */
const FASTER = 0.9;
/**
 * Slowest period a reference may have (47.9 Hz, below ProMotion's 47.95). A page busy with a heavy scene gets its
 * callbacks a steady two to four refreshes apart: stress2 (2026-11-22) saw a 600-unit clash read as 34.8 and 39.8 Hz on
 * the 120 Hz panel and the pacer kept that rate for the session. Nothing slower is ever taken as the display; the pacer
 * then paces from its own rolling estimate, which follows the callbacks as soon as the load drops. Browsers expose no
 * refresh rate to ask instead (the Screen API has none), so the period is always learnt from callbacks.
 */
const SLOWEST_MS = 1000 / 47.9;

export interface DisplayRefreshSnapshot {
  /** rAF cadence of the display the page is on, not a physical display-mode or scan-out measurement. */
  refreshHz: number | null;
  refreshMs: number | null;
  measuredAtMs: number | null;
  samples: number;
  callbacks: number;
  visibleMs: number;
  focusedMs: number;
  /** Whether the reference was measured while the page had focus (null before one). */
  measuredFocused: boolean | null;
  /** References taken so far (a new display, window or focus measures again). */
  measurements: number;
}

/**
 * The display cadence reference of the page, kept up to date for the display the window is actually on. The page
 * owns this observer and disposes it with its animation-frame lifecycle.
 *
 * A later missed refresh must not be mistaken for a slower display, so a reference is replaced only by a new
 * measurement, which starts when something can have changed the display: focus arriving after a reference taken
 * without it, the window resized, sent full screen or moved to another screen (`resize`, `fullscreenchange`, the
 * screen's own `change` and a device-pixel-ratio change), or a window of callbacks clearly faster than the reference
 * (which no missed refresh can produce). The owner's session of 2026-11-22 kept a 120.48 Hz reference taken before
 * the window went full screen on the 165 Hz display and drew 55 frames a second for 40 minutes.
 *
 * A visible page is measured whether or not it has focus. A window qualifies when three quarters of its 64 intervals
 * are one period apart, or (a running match drops callbacks after drawn frames) when two windows in a row show the
 * same period at a lower share. The period is a median around the median interval or its half or third (`estimateRefreshMs`), never the
 * shortest interval, and is snapped to a standard display rate within 1 % (`snapRefreshMs`). A period slower than
 * 47.9 Hz is never taken (a heavy scene's steady cadence), and on one display a reference is only ever replaced by a
 * faster one, so a loaded start can delay the reference but never cap the pacer below the display.
 */
export function startDisplayRefresh(measured?: (sample: DisplayRefreshSnapshot) => void) {
  const intervals: number[] = [];
  let refreshMs: number | null = null;
  let measuredAtMs: number | null = null;
  let measuredFocused: boolean | null = null;
  let measurements = 0;
  /** A new measurement is wanted although a reference exists. */
  let stale = false;
  /**
   * Fastest reference taken on this display. Later measurements never replace it by a slower one (a loaded stretch at
   * two refreshes per callback reads 60 on a 120 Hz panel); only a display change or arriving focus may.
   */
  let fastestMs: number | null = null;
  /** The next accepted measurement may be slower than `fastestMs` (the display or focus changed). */
  let mayBeSlower = true;
  /** The period of the last busy window, for the agreeing pair. */
  let lastBusy: number | null = null;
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
      measurements,
    };
  };
  const restart = () => {
    lastFrame = null;
    intervals.length = 0;
    lastBusy = null;
  };
  const stateChanged = () => {
    account();
    visible = !document.hidden;
    const gainedFocus = !focused && document.hasFocus();
    focused = document.hasFocus();
    // A reference taken without focus is measured again once focus arrives.
    if (gainedFocus && measuredFocused === false) {
      stale = true;
      mayBeSlower = true;
    }
    restart();
  };
  const displayChanged = () => {
    if (refreshMs !== null) stale = true;
    fastestMs = null;
    mayBeSlower = true;
    restart();
  };
  const accept = (period: number) => {
    const snapped = snapRefreshMs(period);
    // A loaded stretch, not a display: keep measuring.
    if (snapped > SLOWEST_MS) return;
    if (!mayBeSlower && fastestMs !== null && snapped > fastestMs * 1.005) {
      stale = false;
      return;
    }
    fastestMs = fastestMs === null || mayBeSlower ? snapped : Math.min(fastestMs, snapped);
    mayBeSlower = false;
    const changed = refreshMs === null || Math.abs(snapped - refreshMs) > refreshMs * 0.005;
    refreshMs = snapped;
    measuredAtMs = performance.now();
    measuredFocused = focused;
    stale = false;
    measurements++;
    if (changed || measurements === 1) measured?.(snapshot());
  };
  const judge = () => {
    const clean = estimateRefreshMs(intervals, { minSamples: MEASURE_WINDOW, minShare: MEASURE_SHARE });
    const busy = clean ?? estimateRefreshMs(intervals, { minSamples: MEASURE_WINDOW, minShare: BUSY_SHARE });
    intervals.length = 0;
    const previousBusy = lastBusy;
    lastBusy = clean === null ? busy : null;
    if (refreshMs !== null && !stale) {
      // The fastest clean cadence over time: a reference read low under load (115.6 and 117.7 Hz on the 120 Hz panel in
      // perf8's battle runs, which took the pacer from 60 to 116 frames a second) is replaced by a faster clean window.
      // Only a standard rate (the clean period snaps to one): run perf8 p8f took a jittery 8.0 ms window for 125 Hz.
      if (clean !== null && snapRefreshMs(clean) !== clean && snapRefreshMs(clean) < refreshMs * 0.995)
        return accept(clean);
      // Kept unless the callbacks come clearly faster than the reference allows: a faster display.
      if (busy !== null && busy < refreshMs * FASTER) stale = true;
      else return;
    }
    if (clean !== null) return accept(clean);
    if (busy !== null && previousBusy !== null && Math.abs(busy - previousBusy) <= previousBusy * AGREE)
      accept((busy + previousBusy) / 2);
  };
  const frame = (at: number) => {
    if (disposed) return;
    account();
    if (visible) callbacks++;
    if (visible) {
      const interval = lastFrame === null ? 0 : at - lastFrame;
      if (interval > 1 && interval < 100) {
        intervals.push(interval);
        if (intervals.length === MEASURE_WINDOW) judge();
      }
    }
    lastFrame = visible ? at : null;
    if (!disposed) raf = requestAnimationFrame(frame);
  };
  const screenTarget = (globalThis as unknown as { screen?: Partial<EventTarget> }).screen;
  const canListenScreen = typeof screenTarget?.addEventListener === 'function';
  let ratio: MediaQueryList | null = null;
  const watchRatio = () => {
    ratio?.removeEventListener?.('change', ratioChanged);
    ratio =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio ?? 1}dppx)`)
        : null;
    ratio?.addEventListener?.('change', ratioChanged);
  };
  const ratioChanged = () => {
    displayChanged();
    watchRatio();
  };
  document.addEventListener('visibilitychange', stateChanged);
  document.addEventListener('fullscreenchange', displayChanged);
  window.addEventListener('focus', stateChanged);
  window.addEventListener('blur', stateChanged);
  window.addEventListener('resize', displayChanged);
  if (canListenScreen) screenTarget!.addEventListener!('change', displayChanged);
  watchRatio();
  raf = requestAnimationFrame(frame);
  return {
    snapshot,
    dispose() {
      if (disposed) return;
      account();
      disposed = true;
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', stateChanged);
      document.removeEventListener('fullscreenchange', displayChanged);
      window.removeEventListener('focus', stateChanged);
      window.removeEventListener('blur', stateChanged);
      window.removeEventListener('resize', displayChanged);
      if (canListenScreen) screenTarget!.removeEventListener!('change', displayChanged);
      ratio?.removeEventListener?.('change', ratioChanged);
      ratio = null;
    },
  };
}
