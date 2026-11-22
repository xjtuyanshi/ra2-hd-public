/**
 * Live frame-rate readout and background log of the play page (development only, and only with `hd-hud=1`: the page
 * imports this module behind `import.meta.env.DEV`).
 *
 * Reuses what the page already measures instead of a second probe: the presented-frame callbacks of the session
 * feel telemetry (the same filter: the HD view's frames while it is shown, the original picture's otherwise), the
 * logic rate and target of the game-speed telemetry (`SpeedRecord`) and the same-origin dev log route of the stall
 * recorder (`POST /__perf/hud`, src/server/perfStallLog.ts, written beside the launcher's other session logs).
 *
 * Cost: a presented frame is two typed-array stores; the display refresh is one more such store per animation frame.
 * Percentiles, the one DOM write and the log record are produced at most twice a second / once a second, never
 * per frame.
 */

/** Sidebar width of the in-game layout in game-frame pixels (same value as hdBridge.ts). */
const SIDEBAR_WIDTH = 168;
/** Page shortcut that shows or hides the readout (the page reserves it from the game while the readout exists). */
export const HUD_KEY = 'F8';
export const HUD_UPDATE_MS = 500;
export const HUD_LOG_MS = 1000;
/** Five-second records kept for the one-line summary on quit: ten minutes. */
export const HUD_HISTORY = 600;
/** Frame-gap capacity: ten seconds of presented frames at up to 800 per second. */
const FRAME_CAPACITY = 8192;
const REFRESH_CAPACITY = 120;
/** Below this share of min(logic target, display refresh) the frame rate is shown red. */
export const HUD_RED_SHARE = 0.85;

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Presented-frame times and the gap before each, in two ring buffers that never grow or allocate. */
export class FrameRing {
  private readonly times = new Float64Array(FRAME_CAPACITY);
  private readonly gaps = new Float64Array(FRAME_CAPACITY);
  private head = 0;
  private size = 0;
  private last = -1;

  /** A discontinuity (another picture, a hidden tab): the next frame starts a new gap chain. */
  break(): void {
    this.last = -1;
  }

  push(now: number): void {
    if (this.last >= 0) {
      this.times[this.head] = now;
      this.gaps[this.head] = now - this.last;
      this.head = (this.head + 1) % FRAME_CAPACITY;
      if (this.size < FRAME_CAPACITY) this.size++;
    }
    this.last = now;
  }

  /** Calls `each(time, gap)` for the frames presented in (now - windowMs, now], newest first. */
  scan(now: number, windowMs: number, each: (time: number, gap: number) => void): void {
    for (let n = 0; n < this.size; n++) {
      const index = (this.head - 1 - n + FRAME_CAPACITY) % FRAME_CAPACITY;
      const time = this.times[index]!;
      if (time <= now - windowMs) break;
      each(time, this.gaps[index]!);
    }
  }
}

export interface FrameStats {
  /** Frames presented in the window. */
  count: number;
  fps: number;
  p95: number | null;
  p99: number | null;
  max: number | null;
  /** Gaps over 50 ms and over 100 ms. */
  over50: number;
  over100: number;
  /** Frame rate of the 99th-percentile gap: the "1 % low". */
  lowFps: number | null;
}

const scratch = new Float64Array(FRAME_CAPACITY);

/** Nearest-rank percentile of an ascending array (same rule as the session feel telemetry). */
export function percentile(sorted: ArrayLike<number>, length: number, p: number): number | null {
  return length ? sorted[Math.max(0, Math.ceil(length * p) - 1)]! : null;
}

/** Rate, gap percentiles and stall counts of the frames presented in the last `windowMs`. */
export function frameStats(ring: FrameRing, now: number, windowMs: number): FrameStats {
  let count = 0;
  let over50 = 0;
  let over100 = 0;
  ring.scan(now, windowMs, (_time, gap) => {
    scratch[count++] = gap;
    if (gap > 50) over50++;
    if (gap > 100) over100++;
  });
  const gaps = scratch.subarray(0, count).sort();
  const p99 = percentile(gaps, count, 0.99);
  return {
    count,
    fps: (count * 1000) / windowMs,
    p95: percentile(gaps, count, 0.95),
    p99,
    max: count ? gaps[count - 1]! : null,
    over50,
    over100,
    lowFps: p99 === null || p99 <= 0 ? null : 1000 / p99,
  };
}

/**
 * Display refresh from animation-frame intervals (1 to 100 ms): the 10th-percentile interval as a rate in Hz. A busy
 * page skips refreshes, which stretches intervals but never shortens them, so the fast end of the distribution follows
 * the display while the median would follow the load. Null with fewer than `minimum` usable intervals.
 */
export function refreshHz(intervals: ArrayLike<number>, length: number, minimum = 20): number | null {
  const usable: number[] = [];
  for (let i = 0; i < length; i++) if (intervals[i]! > 1 && intervals[i]! < 100) usable.push(intervals[i]!);
  if (usable.length < minimum) return null;
  usable.sort((a, b) => a - b);
  return 1000 / usable[Math.floor(usable.length * 0.1)]!;
}

/** Red when the rate is more than 15 % under the lowest of the logic target and the display refresh. */
export function hudIsRed(fps: number, target: number | null, refresh: number | null): boolean {
  const reference = Math.min(target ?? Infinity, refresh ?? Infinity);
  return Number.isFinite(reference) && fps < reference * HUD_RED_SHARE;
}

/** One log record: the window since the previous record (about one second) ending now. */
export interface HudRecord {
  kind: 'hud';
  time: string;
  windowMs: number;
  mode: 'HD' | 'ORIGINAL';
  map: string | null;
  objects: number | null;
  logicFps: number | null;
  targetFps: number | null;
  renderFps: number;
  lowFps: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  stalls50: number;
  stalls100: number;
  /** Texture memory is not exposed cheaply by the HD view; always null for now. */
  textureMemoryBytes: number | null;
  refreshHz: number | null;
  visible: boolean;
  /** Session context the page adds (HdHudHost.extra): logic frame, pacer, display, focus, objects, costs. */
  [field: string]: unknown;
}

/** What `presentationSizes` reads of the HD canvas: its drawing buffer and the box it covers. */
export interface PresentedCanvas {
  width: number;
  height: number;
  shown: boolean;
  cssWidth: number;
  cssHeight: number;
}

/**
 * Sizes that let a session log confirm native-resolution presentation: the HD canvas drawing buffer (device pixels),
 * the CSS box it covers and the buffer pixels per covered device pixel (`density`, 1 = one drawn pixel per screen
 * pixel), the window's inner size, the device pixel ratio and the screen size in CSS and device pixels. `hdCanvas` is
 * null while no HD picture is shown (ORIGINAL mode, no `?hd=1`).
 */
export function presentationSizes(
  canvas: PresentedCanvas | null,
  win: { innerWidth: number; innerHeight: number; devicePixelRatio: number; screen: { width: number; height: number } },
): Record<string, unknown> {
  const dpr = win.devicePixelRatio || 1;
  const shown = canvas && canvas.shown && canvas.width > 0 && canvas.height > 0 ? canvas : null;
  return {
    hdCanvas: shown
      ? {
          w: shown.width,
          h: shown.height,
          cssW: round2(shown.cssWidth),
          cssH: round2(shown.cssHeight),
          density: shown.cssWidth > 0 ? Math.round((shown.width / (shown.cssWidth * dpr)) * 1000) / 1000 : 0,
        }
      : null,
    windowCss: { w: win.innerWidth, h: win.innerHeight },
    dpr: Math.round(dpr * 1000) / 1000,
    screenCss: { w: win.screen.width, h: win.screen.height },
    screenPx: { w: Math.round(win.screen.width * dpr), h: Math.round(win.screen.height * dpr) },
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The HD canvas as the page shows it (`#hd-screen`, created by the HD bridge), or null. */
function presentedHdCanvas(): PresentedCanvas | null {
  const element = document.getElementById('hd-screen');
  if (!(element instanceof HTMLCanvasElement)) return null;
  const rect = element.getBoundingClientRect();
  return {
    width: element.width,
    height: element.height,
    shown: element.style.display !== 'none' && rect.width > 0 && rect.height > 0,
    cssWidth: rect.width,
    cssHeight: rect.height,
  };
}

/** One line for the page console when the page goes away. */
export function hudSummary(records: readonly HudRecord[]): string {
  if (!records.length) return '[hud] no frames recorded';
  const live = records.filter((r) => r.visible);
  const mean = (values: (number | null)[]) => {
    const present = values.filter((v): v is number => v !== null);
    return present.length ? round1(present.reduce((a, b) => a + b, 0) / present.length) : null;
  };
  const worst = (values: (number | null)[]) =>
    values.reduce<number | null>((a, b) => (b === null ? a : a === null || b > a ? b : a), null);
  const low = live.reduce<number | null>(
    (a, r) => (r.lowFps === null ? a : a === null || r.lowFps < a ? r.lowFps : a),
    null,
  );
  return (
    `[hud] ${round1(records.reduce((total, r) => total + r.windowMs, 0) / 60000)} min: render ${mean(live.map((r) => r.renderFps))} fps avg, ` +
    `1%-low ${low === null ? '-' : round1(low)} (worst window), logic ${mean(live.map((r) => r.logicFps))}/` +
    `${mean(live.map((r) => r.targetFps))}, refresh ${mean(live.map((r) => r.refreshHz))} Hz, ` +
    `worst gap ${worst(live.map((r) => r.maxMs))} ms, stalls >50 ms ${live.reduce((n, r) => n + r.stalls50, 0)}, ` +
    `>100 ms ${live.reduce((n, r) => n + r.stalls100, 0)}`
  );
}

export interface HdHudHost {
  /** The picture element (its box locates the tactical view). */
  screen: HTMLCanvasElement;
  /** Game-frame width in pixels, null before the first frame. */
  frameWidth(): number | null;
  /**
   * Extra fields for each log record (once a second): cheap reads of state the page already keeps. Errors are
   * ignored so the readout never breaks the page.
   */
  extra?(): Record<string, unknown> | null;
  /** Where records go; default '/__perf/hud'. Null keeps the in-memory history only. */
  endpoint?: string | null;
}

export interface HdHud {
  /** A frame was presented (the feel telemetry's filter already applied). */
  frame(mode: 'hd' | 'original'): void;
  /** The latest game-speed record, null when no battle runs. */
  speed(
    record: { logicFps: number; targetFps: number | null; map: string | null; objects: number | null } | null,
  ): void;
  toggle(): void;
  records(): HudRecord[];
  dispose(): void;
}

export function startHdHud(host: HdHudHost): HdHud {
  const endpoint = host.endpoint === undefined ? '/__perf/hud' : host.endpoint;
  const ring = new FrameRing();
  const refreshIntervals = new Float64Array(REFRESH_CAPACITY);
  let refreshCount = 0;
  let refreshHead = 0;
  let lastRaf = -1;
  let mode: 'hd' | 'original' | null = null;
  let logic: { logicFps: number; targetFps: number | null; map: string | null; objects: number | null } | null = null;
  const history: HudRecord[] = [];
  let gone = false;
  let posting = false;
  // Records wait here while a post is in flight and go out together with the next one (none lost at 1 Hz).
  const pending: HudRecord[] = [];
  let shown = true;
  let disposed = false;
  let lastText = '';
  let lastRed = false;
  let lastPlacement = '';
  let lastLogAt = performance.now();

  const parent = host.screen.parentElement ?? document.body;
  const element = document.createElement('div');
  element.id = 'hd-hud';
  element.setAttribute('aria-hidden', 'true');
  element.style.cssText =
    'position:fixed;z-index:2147483000;pointer-events:none;margin:0;padding:3px 6px;border-radius:3px;' +
    'background:rgba(0,0,0,0.55);color:#d8f0d8;font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;' +
    'white-space:pre;text-align:right;visibility:hidden;';
  parent.appendChild(element);

  const refreshNow = () => refreshHz(refreshIntervals, refreshCount);
  const raf = (at: number) => {
    if (disposed) return;
    if (lastRaf >= 0) {
      refreshIntervals[refreshHead] = at - lastRaf;
      refreshHead = (refreshHead + 1) % REFRESH_CAPACITY;
      if (refreshCount < REFRESH_CAPACITY) refreshCount++;
    }
    lastRaf = at;
    rafHandle = requestAnimationFrame(raf);
  };
  let rafHandle = requestAnimationFrame(raf);

  const visibility = () => {
    // Callbacks pause while hidden: the first interval after coming back is not a frame gap.
    lastRaf = -1;
    ring.break();
  };
  document.addEventListener('visibilitychange', visibility);

  const place = () => {
    const rect = host.screen.getBoundingClientRect();
    const width = host.frameWidth();
    const scale = width ? rect.width / width : 1;
    // The main menu's button column has the sidebar's width too.
    const right = Math.round(window.innerWidth - rect.right + SIDEBAR_WIDTH * scale + 6);
    const top = Math.round(rect.top + 6);
    const key = `${right},${top}`;
    if (key === lastPlacement) return;
    lastPlacement = key;
    element.style.right = `${right}px`;
    element.style.top = `${top}px`;
  };

  const update = () => {
    if (disposed || !shown || document.hidden) return;
    const now = performance.now();
    const second = frameStats(ring, now, 1000);
    const ten = frameStats(ring, now, 10000);
    const five = frameStats(ring, now, 5000);
    const refresh = refreshNow();
    const target = logic?.targetFps ?? null;
    const fps = round1(second.fps);
    const text =
      `${mode === 'original' ? 'ORIGINAL' : 'HD'}  ${fps.toFixed(1)} fps  1%low ${ten.lowFps === null ? '--' : ten.lowFps.toFixed(0)}\n` +
      `logic ${logic ? logic.logicFps.toFixed(1) : '--'} / ${target === null ? '--' : target.toFixed(1)}\n` +
      `display ${refresh === null ? '--' : Math.round(refresh)} Hz  gap ${five.max === null ? '--' : five.max.toFixed(0)} ms`;
    // Outside a battle the original picture is presented only when it changes: no rate to hold.
    const red = logic !== null && hudIsRed(second.fps, target, refresh);
    if (text !== lastText) {
      lastText = text;
      element.textContent = text;
    }
    if (red !== lastRed) {
      lastRed = red;
      element.style.color = red ? '#ff6b6b' : '#d8f0d8';
    }
    place();
    element.style.visibility = 'visible';
  };

  const log = () => {
    if (disposed || document.hidden) return;
    const now = performance.now();
    // The window is the time since the previous record, so a stall is counted in exactly one record.
    const windowMs = Math.max(1, now - lastLogAt);
    lastLogAt = now;
    const five = frameStats(ring, now, windowMs);
    const record: HudRecord = {
      kind: 'hud',
      time: new Date().toISOString(),
      windowMs: Math.round(windowMs),
      mode: mode === 'original' ? 'ORIGINAL' : 'HD',
      map: logic?.map ?? null,
      objects: logic?.objects ?? null,
      logicFps: logic ? round1(logic.logicFps) : null,
      targetFps: logic?.targetFps ?? null,
      renderFps: round1(five.fps),
      lowFps: five.lowFps === null ? null : round1(five.lowFps),
      p95Ms: five.p95 === null ? null : round1(five.p95),
      p99Ms: five.p99 === null ? null : round1(five.p99),
      maxMs: five.max === null ? null : round1(five.max),
      stalls50: five.over50,
      stalls100: five.over100,
      textureMemoryBytes: null,
      refreshHz: (() => {
        const hz = refreshNow();
        return hz === null ? null : round1(hz);
      })(),
      visible: true,
    };
    try {
      Object.assign(record, presentationSizes(presentedHdCanvas(), window));
    } catch {
      // Sizes are best effort.
    }
    try {
      const extra = host.extra?.();
      if (extra) Object.assign(record, extra);
    } catch {
      // Extra context is best effort.
    }
    history.push(record);
    if (history.length > HUD_HISTORY) history.shift();
    if (gone || endpoint === null) return;
    pending.push(record);
    if (pending.length > HUD_HISTORY) pending.shift();
    if (posting) return;
    posting = true;
    const batch = pending.splice(0);
    void fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
      keepalive: true,
    })
      .then((response) => {
        if (response.status === 404 || response.status === 405) gone = true;
      })
      .catch(() => undefined)
      .finally(() => {
        posting = false;
      });
  };

  const updateTimer = window.setInterval(update, HUD_UPDATE_MS);
  const logTimer = window.setInterval(log, HUD_LOG_MS);
  let summarized = false;
  const summarize = () => {
    if (summarized) return;
    summarized = true;
    console.info(hudSummary(history));
  };
  window.addEventListener('pagehide', summarize);
  const key = (event: KeyboardEvent) => {
    if (
      event.key !== HUD_KEY ||
      event.repeat ||
      (event.target as HTMLElement | null)?.closest?.('input, select, textarea')
    )
      return;
    event.preventDefault();
    toggle();
  };
  window.addEventListener('keydown', key);
  const toggle = () => {
    shown = !shown;
    element.style.visibility = shown ? 'visible' : 'hidden';
    if (shown) update();
  };

  return {
    frame(next) {
      if (disposed) return;
      if (next !== mode) {
        mode = next;
        ring.break();
      }
      ring.push(performance.now());
    },
    speed(record) {
      logic = record;
    },
    toggle,
    records: () => history.slice(),
    dispose() {
      if (disposed) return;
      summarize();
      disposed = true;
      cancelAnimationFrame(rafHandle);
      window.clearInterval(updateTimer);
      window.clearInterval(logTimer);
      window.removeEventListener('pagehide', summarize);
      window.removeEventListener('keydown', key);
      document.removeEventListener('visibilitychange', visibility);
      element.remove();
    },
  };
}
