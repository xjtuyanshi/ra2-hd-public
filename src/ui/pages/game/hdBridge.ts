import { setSessionShortcutCode } from './gameInput';
import { parseAliveParams } from '../../../../packages/hd-renderer/src/livingWorld';
import { parsePageEviction } from '../../../../packages/hd-renderer/src/live/pageEviction';
import { parseLookTier } from '../../../../packages/hd-renderer/src/live/lookTier';
import { parseMapMood, type MapMoodMode } from '../../../../packages/hd-renderer/src/ra2/mapMood';
import { parseWaterStyle, WATER_STYLES, type WaterStyle } from '../../../../packages/hd-renderer/src/ra2/waterStyles';
import type { VmShell } from '../../../adapter/vmShell';
import type { VmFrame } from '../../../vm86/win32';
import type { GameRenderEffects, GameRenderSidebar, GameRenderState } from '../../../games/renderState';
import {
  RENDER_PASSTHROUGH,
  RENDER_PASSTHROUGH_ALL,
  RENDER_PASSTHROUGH_KEY_RGB565,
} from '../../../games/renderPassthrough';
import type { FrameRect, VmFrameRenderer } from './vmFrameRenderer';
import type { HdUi } from './hdUi';
import type { HdCommandOverlay } from './hdCommandOverlay';
import type { HdStallMonitor, HdStallActivity } from './hdStallMonitor';
import { devicePixelBox } from './devicePixelBox';
import type { LookPreset } from '../../../../packages/hd-renderer/src/HdRenderer';
import type { LiveSnapshot, LiveView, LiveWarmType } from '../../../../packages/hd-renderer/src/live/liveView';
import {
  browserWarmStorage,
  readShownLayout,
  readTopEffects,
  readWarmTypes,
  warmTypeKey,
  writeShownLayout,
  writeTopEffects,
  writeWarmTypes,
  WARM_TYPES_LIMIT,
  type HdShownLayout,
} from './hdWarmStore';
import { parseWeatherParams } from '../../../../packages/hd-renderer/src/weatherParams';
import { QualityGovernor } from '../../../../packages/hd-renderer/src/qualityGovernor';
import { FramePacer } from '../../../graphics/framePacer';
import type { FrameShiftRegion } from '../../../graphics/frameShift';
import { createWebGpuFrameCapture } from '../../../graphics/webGpuFrameCapture';
import { t } from '../../shared/i18n/translate';
import { MENU_UPLOAD_PIXELS, MENU_WARM_PACE, MenuInputClock } from './hdMenuWarm';

/** Farm directory selected by the optional baked-vehicle page path. */
export const VEHICLE_PAGES_DIR = 'vehicles-pages';

/**
 * HD remaster bridge (development only, `?hd=1`): draws the running match with the HD renderer on a canvas under the
 * game canvas. The game's frame is made transparent over the tactical view, so the original sidebar, command bar and
 * cursor stay on top and every click still goes to the game unchanged; only the battlefield picture is replaced.
 *
 * With native overlay passthrough (src/games/renderPassthrough.ts; the page opts the VM in for `?hd=1`) the game stops
 * drawing the world categories in `?hd-passthrough=` (default all: terrain,objects,effects; also `none` or a number) and
 * only key-coloured pixels become transparent: selection brackets, health bars, the band box, placement grid, target
 * lines, text and every other native overlay stay on top. Only the terrain category fills the tactical view with the key
 * colour, so a set without terrain (e.g. `objects,effects`) cannot be keyed: the game still skips those categories, but
 * the page makes the whole tactical rectangle transparent, as it does without passthrough (other games, patches not
 * installed, `none`).
 *
 * Compositing needs the WebGL2 frame renderer (an alpha drawing buffer); with Canvas 2D the bridge does not start.
 *
 * The map's HD cache must exist locally (pnpm hd:prepare -- --map <map>); without it, or outside a battle, the original
 * frame is shown as usual. A map whose view failed to load is tried again after LOAD_RETRY_MS or at the next match on
 * it, so a cache built while the page stays open is picked up without a reload. While a match runs on such a map the
 * host is told why the original picture is shown (`publishStatus`), once per match (see NOTICE_MS).
 *
 * Every route keeps the game's complete, live original picture while HD prepares. A complete HD scene
 * cross-fades in over 300 ms at match start and after reader recovery; no deadline can expose missing units. Passthrough
 * is enabled only after that live-picture fade, and its overlays take over on an actual keyed native frame.
 * Failed preparation leaves the original playable and publishes only a small status notice.
 *
 * The game names the same scenario in different casings (the skirmish menu's `2Peaks`, then `2PEAKS.MAP` once the
 * match runs) and the development server resolves cache names without regard to case, so maps are compared by their
 * lower-cased name: a casing change is neither another map nor a reason to load the view a second time.
 */
export interface HdBridgeHost {
  vm: VmShell;
  screen: HTMLCanvasElement;
  frameRenderer: VmFrameRenderer;
  /** Redraw the game frame (the transparent rectangle changed). */
  invalidate(): void;
  /** Draw the game picture again at once, in the same display frame (its marks moved), presenting a newer one if due. */
  redrawPicture?(): void;
  /** Current guest frame size, or null before the first frame. */
  frameSize(): { width: number; height: number } | null;
  /** Read-only local input position; cursor shape always comes from the guest snapshot. */
  pointerPosition?(): Readonly<{ x: number; y: number }> | null;
  pageCursor?(): boolean | undefined;
  /** Startup display cadence, independent of later drawing stalls. */
  displayRefreshMs?(): number | null;
  /**
   * Show a short localized notice over the game picture, or clear it with null: why the running match shows the
   * original picture instead of the HD view (the map has no HD cache, or its view failed to load).
   */
  publishStatus?(text: string | null): void;
  /**
   * The quality tier the shown HD view draws with (0 = everything, see HdRenderer.setQualityTier) out of `tiers`, or
   * null while the original picture is on screen. Called when it changes.
   */
  publishQuality?(tier: number | null, tiers: number): void;
  /**
   * Stalls of the current match: how many presented frames came more than 150 ms late while it ran, and the longest
   * such gap in ms; (0, 0) when another match begins (see hdStallMonitor.ts).
   */
  publishStalls?(count: number, longestMs: number): void;
  /** A shown HD canvas draw and the logic snapshot it used. */
  presented?(frame: number): void;
  /** Complete snapshot delivered to the page, before its next draw opportunity. */
  stateReceived?(frame: number): void;
}

/** The native core's renderHealth diagnostics (epoch milliseconds, null when healthy). */
interface NativeRenderHealth {
  unreadableSinceEpochMs?: number | null;
  incompleteSinceEpochMs?: number | null;
  /** NativeCore's NativeIncompleteCause: 'time-budget', 'capacity' or 'other'; null while unknown. */
  incompleteCause?: string | null;
  /** Last truncated capture of this battle, kept across completed render states. */
  lastTruncatedAtEpochMs?: number | null;
  /** Cumulative mirror publications and truncated ones; their differences between two reports give a miss share. */
  mirrors?: number;
  truncatedMirrors?: number;
}

/**
 * The frame time the shown view is held to (60 presented frames a second, also on a faster display): when frames stay
 * above it for seconds and giving up passes makes them shorter, the view gives up its least visible passes tier by
 * tier, and takes them back after a calm stretch (QualityGovernor). `?hd-governor=0` keeps every pass whatever the
 * frame rate.
 */
const FRAME_BUDGET_MS = 1000 / 60;
/**
 * Frame rates the shown view is held to (FramePacer, src/graphics/framePacer.ts): 60 while the game keeps up with its
 * speed setting, 40 and then 30 while it does not. The emulator's thread is scheduled below the threads that draw, so
 * every frame the view draws costs the game speed: with the view drawing on every frame of a 120 Hz display a
 * six-player match reached 40 logic frames a second of the 62.5 its setting asks for, held to 40 frames it reached 62
 * (measurements in docs/remaster/HD_BRIDGE.md, "Frame rate").
 */
const PACE_RATES = [60, 40, 30] as const;
/** How often the shown view asks how the game is doing: one diagnostics request on the emulator's thread. */
const PACE_SAMPLE_MS = 1000;

/**
 * Why a starved capture returned the match to the original picture, for its notice: `too-large` (the agent's page cap,
 * or a time-budget miss in a match of LARGE_MATCH_OBJECTS or more), `busy` (a time-budget miss in a smaller match: the
 * computer is short of time, not the match too large) or `behind` (the cause is not known).
 */
export type HdStarvedKind = 'too-large' | 'busy' | 'behind';

export function classifyStarvedCapture(cause: string | null | undefined, objects: number): HdStarvedKind {
  if (cause === 'capacity' || objects >= LARGE_MATCH_OBJECTS) return 'too-large';
  return cause === 'time-budget' ? 'busy' : 'behind';
}

/** How long the original picture is held after the `count`th starved fallback of a match (1-based). */
export function starvedHoldMs(count: number): number {
  return Math.min(STARVED_HOLD_MS * 2 ** Math.max(0, count - 1), STARVED_HOLD_MAX_MS);
}

/** `?hd-pace=`: what holds the shown view's frame rate (see parseHdPace). */
export type HdPaceMode = { kind: 'auto' } | { kind: 'fixed'; rate: number } | { kind: 'off' };

/**
 * `?hd-pace=`: `auto` (default) holds the view to 60 frames a second and lowers that while the game is behind its
 * speed setting; a number (10..240) holds it to that rate whatever the game does (`cap` is 60); `off` draws on every
 * display frame, as before the pacer existed (measurements and A/B checks).
 */
export function parseHdPace(value: string | null): HdPaceMode {
  if (value === 'off') return { kind: 'off' };
  if (value === 'cap') return { kind: 'fixed', rate: PACE_RATES[0] };
  const rate = value === null || value.trim() === '' ? NaN : Number(value);
  if (Number.isFinite(rate) && rate >= 10 && rate <= 240) return { kind: 'fixed', rate };
  return { kind: 'auto' };
}

/**
 * How far over the budget the frames of a verdict window may be on average (without the window's longest frames, see
 * QualityGovernor) before the window counts as over it. A browser does not always pace a slow view in whole refresh
 * intervals: a view short of time was measured presenting a steady 18.1 to 18.4 ms (55 frames a second), which a wide
 * margin took for holding 60; on budget the frames are 16.6 to 16.8 ms. Paced in whole intervals, this margin is
 * crossed when more than about one frame in eleven is late (below 55 frames a second).
 */
const FRAME_BUDGET_MARGIN = 1.04;

/** YR's in-game layout around the tactical view: sidebar on the right, command bar at the bottom (engine pixels). */
const SIDEBAR_WIDTH = 168;
const COMMAND_BAR_HEIGHT = 32;
/** After passthrough is switched off, frames the game already rendered may still carry the key colour. */
const PASSTHROUGH_TRAIL_MS = 500;
/** Brief state gaps (including other input windows) keep the last HD picture instead of flashing the original. */
const STATE_HIDE_HOLD_MS = 500;
/** A pending reader must never leave its last HD picture on screen indefinitely. */
const STATE_REQUEST_STALL_MS = 1000;
/**
 * A native capture truncated for this long without one completed render state is not catching up: the match has
 * outgrown what the agent copies per frame (round 9e #10 froze the HD picture over a live game for 5.5 minutes, and a
 * save of that match never left the preparation notice). Short truncations while scrolling end well within it.
 */
const CAPTURE_STARVED_MS = 2000;
/**
 * Live data, 2026-11-13: YR Allied 1 at the real 12 ms capture budget, machine load 24-40 with scrolling, recovered
 * from truncation episodes up to about 1.4 s. A frozen HD picture over a live game is a cover: after 1 s shown,
 * fade in the live original and let the existing hold/calm rule decide the return. Preparation still gets 2 s.
 */
const CAPTURE_STALL_SHOWN_MS = 1000;
/** While shown HD waits on missing states, sample closely enough to decide near its one-second stall limit. */
const CAPTURE_STALL_PROBE_MS = 250;
/** While the preparation notice waits on such a capture, the health report is read this often. */
const CAPTURE_PROBE_MS = 1000;
/**
 * A starved capture is not always a match that outgrew the agent. On 2026-11-11 YR Allied 1 (271-354 objects) at a
 * machine load of 13-19 switched between HD and the original every 1.5-4 s for 100 s: every truncation was a
 * time-budget miss (agent fault reason 1, about 40% of captures), none a page-capacity fault, and at load 7.7 the same
 * mission never starved. The original picture therefore stays for at least STARVED_HOLD_MS after such a fallback,
 * doubled on every further one in the same match up to STARVED_HOLD_MAX_MS, and HD returns only after the capture
 * meets the calm rule below. The original picture stays fully playable meanwhile.
 */
const STARVED_HOLD_MS = 10_000;
const STARVED_HOLD_MAX_MS = 120_000;
const STARVED_CALM_MS = 5_000;
/**
 * What "calm" means after the hold. Requiring no truncation at all kept the original picture for good on a computer
 * that only misses now and then: on 2026-11-13 (YR Allied 1, capture budget squeezed to 4 ms with
 * ?native-capture-budget-us, load 12-17) about one capture in 25 still missed after the load ended and HD never came
 * back, although at that rate complete states arrive many times a second. The capture is calm when, over
 * STARVED_CALM_MS, at most STARVED_CALM_TRUNCATED_SHARE of its publications were truncated (Allied 1 starved HD at
 * 24-35% on 2026-11-11, and at 30% on 2026-11-13 it held for minutes before one two-second gap) and complete states
 * kept arriving with no gap above STARVED_CALM_GAP_MS. A paused game also qualifies when neither counter advances,
 * no truncation occurred in the window, and a complete state arrived since fallback. Without the publication
 * counters (an older core) the earlier rule applies: no truncation for STARVED_CALM_MS.
 */
const STARVED_CALM_TRUNCATED_SHARE = 0.1;
const STARVED_CALM_GAP_MS = 750;
/** HD shown this long without starving again starts the hold over at STARVED_HOLD_MS. */
const STARVED_RESET_MS = 60_000;
/**
 * Objects from which a starved capture is called a too-large match even when the agent only reports a time-budget
 * miss: the small mission that starved on a busy computer had 271-354 objects, the oversized match of round 9e #10
 * 16 741 infantry; this is about their geometric mean. A page-capacity fault is too large at any object count.
 */
const LARGE_MATCH_OBJECTS = 2_500;
/** A health report that never answers must not block every later check. */
const HEALTH_TIMEOUT_MS = 2000;
/** Blend two live pictures without fading the independent pointer or the sidebar. */
const CROSS_FADE_MS = 300;
/** A busy or incomplete native mirror is transient, not evidence of missing passthrough support. */
const PASSTHROUGH_RETRY_MS = 250;
/**
 * Minimum time between two snapshot requests while the HD view shows the current map. Each request runs on the
 * emulator's thread (a snapshot whose logic frame moved on is read in full; an unchanged one comes back as the
 * identical object). About 60 Hz follows a 60 Hz display frame for frame, while 120/144 Hz displays poll every second
 * or third frame; LiveView interpolates between snapshots.
 */
const ACTIVE_POLL_MS = 15;
/** Native simulation snapshots must keep arriving when display frames or art preparation are slow. */
const NATIVE_POLL_MS = 1000 / 60;
/**
 * Poll interval while a snapshot would be read for nothing: the current map has no HD view (cache missing or still
 * loading), the bridge is toggled off, or the VM does not answer. Polling continues only to notice a map change, and
 * the faster rate resumes on the next animation frame once the view is ready or re-enabled.
 */
const IDLE_POLL_MS = 1000;
/**
 * Wait before a map whose HD view failed to load (cache missing or incomplete, the development server restarting, a
 * WebGPU error) is fetched again at the idle poll rate; a new match on the map retries at once. Long enough that a map
 * without a cache costs one failed fetch per wait, not one per poll.
 */
const LOAD_RETRY_MS = 30_000;
/**
 * Most drawing-buffer pixels of the HD canvas. The buffer normally has exactly the device pixels the canvas covers
 * (about 7.3 million for a 1920x1080 game at two device pixels per game pixel); the multisampled scene targets cost
 * roughly 100 bytes per pixel, so a larger rectangle (a 5K display, a browser zoomed far in) renders at this budget and
 * is scaled up by the compositor instead of exhausting GPU memory.
 */
// A 4112x2580 device-pixel page needs 10,608,960 pixels before excluding the sidebar.
const MAX_BUFFER_PIXELS = 12_000_000;
/**
 * `?hd-scale=`: share of the device pixels (per axis, 0.5..1) the HD scene is drawn at; the compositor scales the
 * canvas up to the same rectangle. Default 1: one buffer pixel per device pixel. A quality trade for GPUs that cannot
 * fill a high-density display in time (0.75 draws 56 % of the pixels and is visibly softer at 1:1): opt-in only,
 * never chosen by the page itself. The interface canvas (#hd-ui) is not affected.
 */
export function parseHdScale(value: string | null): number {
  const scale = value === null || value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(scale) ? Math.min(1, Math.max(0.5, scale)) : 1;
}
/**
 * Resolution steps of the frame-time safeguard, below its quality tiers (QualityGovernor): shares of the drawn size
 * per axis (1, 0.72, 0.52, 0.36, 0.25 of the pixels). A GPU that cannot fill the display in time (a base M4 at
 * 5120x2880, measured 2026-11-25: 32 frames a second with 100-250 ms frames every 200 ms) is held to its budget by
 * drawing fewer pixels, which the compositor scales up; the governor takes steps back up after calm stretches, so a
 * fast GPU returns to the full size. `?hd-governor-res=0` keeps the size fixed.
 */
export const RESOLUTION_STEPS = [1, 0.85, 0.72, 0.6, 0.5] as const;
/**
 * Drawn pixels a shown view starts at when its display asks for more (by display pixels, before any frame is
 * measured): the governor starts at the resolution step that fits and tries larger ones once frames hold their budget.
 * Measured on a base M4 (2026-11-25, 5120x2880 page, 60 Hz): 3.5 MP drawn 46 frames a second with a 50 ms frame every
 * second, 2.1 MP held 60 (1 % low 56).
 */
export const START_PIXELS = 2_500_000;
/** First resolution step (index into RESOLUTION_STEPS) whose drawn size fits START_PIXELS for `pixels` drawn pixels. */
export function startResolutionStep(pixels: number): number {
  for (let step = 0; step < RESOLUTION_STEPS.length; step++)
    if (pixels * RESOLUTION_STEPS[step]! ** 2 <= START_PIXELS) return step;
  return RESOLUTION_STEPS.length - 1;
}
/**
 * `?hd-maxpx=`: an opt-in cap on the HD scene's drawn pixels after `hd-scale` (`1080p` = 1920x1080, `1440p` =
 * 2560x1440, `4k` = 3840x2160, or a pixel count of at least one million). Absent or unreadable: only the built-in
 * MAX_BUFFER_PIXELS budget applies. On a display at or below the cap nothing changes; above it the compositor
 * scales the smaller buffer up, so it is a memory/quality trade for 16 GB machines, never chosen by the page itself.
 */
export function parseHdMaxPixels(value: string | null): number {
  const named: Record<string, number> = { '1080p': 1920 * 1080, '1440p': 2560 * 1440, '4k': 3840 * 2160 };
  const key = (value ?? '').trim().toLowerCase();
  if (key in named) return named[key]!;
  const pixels = key === '' ? NaN : Number(key);
  return Number.isFinite(pixels) && pixels >= 1_000_000 ? Math.min(pixels, MAX_BUFFER_PIXELS) : MAX_BUFFER_PIXELS;
}
/**
 * How long the notice that a match shows the original picture stays up once the match is running. It is information
 * for the start of a match, not a banner for all of it: it returns at the next match on a map without an HD view, not
 * on every failed retry. The map is known, and its load fails, while the game still shows its loading screen, so the
 * time counts from the first logic frame after the failure, not from the failure.
 */
const NOTICE_MS = 12_000;

/**
 * Complete frames in a row (LiveView.settledFrames) before the view replaces the original picture. The first complete
 * frame builds the shaders and pipelines of everything new in it and can take a quarter of a second; the following
 * ones show that frames have their normal cost again.
 */
const REVEAL_SETTLED_FRAMES = 3;
/**
 * Pace of the preparation once the scenario has objects (the game's own picture is, or is about to be, on screen):
 * new kinds of art added per frame (LiveView.newArtPerFrame) and atlas-page pixels uploaded per frame
 * (LiveView.hiddenUploadPixels), the same as a shown view uploads.
 */
const HIDDEN_NEW_ART_PER_FRAME = 1;
const HIDDEN_UPLOAD_PIXELS = 8 << 20;
const HIDDEN_WARM_PACE = { budgetMs: 12, maxGroups: 8, maxNew: 1 };
/**
 * Active native battlefield preparation while "Preparing…" is shown on a running match (`stateFrame >= 1`): async
 * pipelines and stand-in graphs keep frame tasks short while admitting opening art and upload strips faster than the
 * idle/menu pace, still bounded by `HIDDEN_GPU_BACKLOG_MS` so the live original picture never stalls.
 */
const BATTLE_PREP_NEW_ART_PER_FRAME = 6;
const BATTLE_PREP_WARM_PACE = { budgetMs: 48, maxGroups: 24, maxNew: 2 };
const LOADING_WARM_PACE = { budgetMs: 100, maxGroups: 64, maxNew: 8 };
/**
 * Out of sight the view waits while the GPU is this far behind (LiveView.hiddenGpuBacklogMs), so its uploads and
 * frames never queue seconds of work in front of the game's own picture. Behind a loading screen it uploads two
 * in-match strips per frame instead of whole pages: one frame that copied two 66 M pixel pages left the GPU 2.4 s
 * behind, and the match (and its first battle picture) started inside that wait (ALL01UMD, 2026-11-14).
 */
const HIDDEN_GPU_BACKLOG_MS = 50;
const LOADING_UPLOAD_PIXELS = HIDDEN_UPLOAD_PIXELS * 2;
/** Out of sight and complete, the view only needs an occasional frame until the match starts (every Nth tick). */
const HIDDEN_IDLE_TICKS = 12;
/**
 * The kinds of object a match shows are collected for the next match's preparation (hdWarmStore.ts) every
 * WARM_COLLECT_FRAMES logic frames during its first WARM_COLLECT_UNTIL_FRAME (about five minutes at normal speed:
 * starting units, the opening buildings and what they produce first). Later kinds are left to load when they appear,
 * so a loading screen never has to prepare a whole tech tree.
 */
const WARM_COLLECT_FRAMES = 60;
const WARM_COLLECT_UNTIL_FRAME = 6000;

/** Times (performance.now(), ms) of the current match's HD start; null until reached. Diagnostics only. */
export interface HdBridgeTimeline {
  map: string | null;
  /** First complete snapshot for this match, before art preparation or reveal. */
  firstStateAt: number | null;
  /** First nonzero passthrough request and its successful reply for this match. */
  passthroughRequestedAt: number | null;
  passthroughAcceptedAt: number | null;
  /** The view's load began (the map became known) and ended (`live view ready`). */
  loadAt: number | null;
  readyAt: number | null;
  /** A remembered list was handed to the view, with its length; when the view first drew it completely. */
  warmAt: number | null;
  warmTypes: number;
  warmSettledAt: number | null;
  /** First snapshot with objects; first snapshot whose logic frame is past 0 (the match runs). */
  objectsAt: number | null;
  matchAt: number | null;
  /** The complete view began replacing the original picture. */
  revealedAt: number | null;
  revealReason: 'settled' | null;
  /** First battle-size picture received; distinct from the first decoded state. */
  firstBattleFrameAt: number | null;
  /** The live original-to-HD fade began and completed. */
  fadeStartedAt: number | null;
  fadeFinishedAt: number | null;
  /** Recovery ghost began waiting for the unkeyed original, and ended (including cancellation or timeout). */
  fadeOutStartedAt: number | null;
  fadeOutFinishedAt: number | null;
  /** Art still on its way when the view was shown; complete reveals record zero. */
  revealLoading: number;
  /** Legacy diagnostic fields retained for saved-observation readers; always null. No curtain is created. */
  curtainAt: number | null;
  curtainLiftedAt: number | null;
  /** Page-session history, including matches that ended before the current one. */
  transitions: HdBridgeTransition[];
  transitionsOmitted: number;
}

export interface HdBridgeTransition {
  atMs: number;
  time: string;
  map: string | null;
  frame: number;
  from: 'original' | 'hd';
  to: 'original' | 'hd';
  reason: string;
}

/** Page-clock observations at the bridge boundary, independent of rAF and the game's target frame rate. */
export interface HdBridgeCounters {
  distinctStates: number;
  drawnFrames: number;
  shownFrames: number;
  /** First successful LiveView.render(), including preparation out of sight. */
  firstDrawAtMs: number | null;
  /** First completed HD picture shown on this page (performance.now(), from navigation). */
  firstShownDrawAtMs: number | null;
  lastStateAtMs: number | null;
  lastStateFrame: number | null;
  lastStateMap: string | null;
}

/** Only the native visibility, camera bounds and weapon effects needed by combat observation. */
export interface HdBridgeCombatState extends Pick<GameRenderState, 'frame' | 'view' | 'shroud'> {
  sidebar: {
    frame: GameRenderSidebar['frame'];
    layout: Pick<GameRenderSidebar['layout'], 'sidebar' | 'commandBar'>;
  } | null;
  effects:
    | (Pick<
        GameRenderEffects,
        'anims' | 'voxelAnims' | 'bullets' | 'lineTrails' | 'lasers' | 'electricBolts' | 'radBeams' | 'waves'
      > & {
        /** Partial animation evidence must not establish complete combat observation. */
        animsTruncated: boolean;
      })
    | null;
}

/** Development-only readback of an actual completed HD canvas draw. */
export interface HdBridgeDrawCapture {
  frame: number;
  drawAtMs: number;
  shown: boolean;
  nativeSize: { width: number; height: number };
  view: GameRenderState['view'];
  map: string | null;
  rect: FrameRect;
  state: HdBridgeCombatState;
  passthrough: { flags: number; keyed: boolean; unsupported: boolean };
  interpolation: 'normal LiveView interpolation';
  width: number;
  height: number;
  format: string;
  pixels: Uint8Array;
}

const MAX_COMBAT_DIAGNOSTIC_ANIMS = 8192;
const combatSnapshot = (state: GameRenderState | null): HdBridgeCombatState | null => {
  if (!state) return null;
  const { frame, view, shroud, sidebar, effects } = state;
  return structuredClone({
    frame,
    view,
    shroud,
    sidebar: sidebar
      ? {
          frame: sidebar.frame,
          layout: { sidebar: sidebar.layout.sidebar, commandBar: sidebar.layout.commandBar },
        }
      : null,
    effects: effects
      ? {
          // The bridge reports real animation metadata without assigning game
          // meaning to type IDs. A development observer owns that policy.
          anims: effects.anims.slice(0, MAX_COMBAT_DIAGNOSTIC_ANIMS),
          animsTruncated: effects.anims.length > MAX_COMBAT_DIAGNOSTIC_ANIMS,
          voxelAnims: effects.voxelAnims,
          bullets: effects.bullets,
          lineTrails: effects.lineTrails,
          lasers: effects.lasers,
          electricBolts: effects.electricBolts,
          radBeams: effects.radBeams,
          waves: effects.waves,
        }
      : null,
  });
};

export interface HdBridgeCapture {
  startAtMs: number;
  endAtMs: number | null;
  startStateFrame: number | null;
  endStateFrame: number | null;
  startStateMap: string | null;
  endStateMap: string | null;
  distinctStates: number;
  drawnFrames: number;
  shownFrames: number;
  /** Arrival timestamps for distinct map/logic-frame identities, not requests or repeated unchanged replies. */
  deliveries: { atMs: number; frame: number; map: string }[];
  /** Completed render calls, including whether the HD picture was shown at that draw. */
  draws: { atMs: number; frame: number; shown: boolean }[];
  /** Records beyond the bound are counted above, but omitted from the timestamp arrays. */
  truncated: boolean;
}

/** Enough for a minute at 240 Hz; a forgotten development capture must not grow without a bound. */
const CAPTURE_RECORDS = 20_000;

const emptyTimeline = (map: string | null): HdBridgeTimeline => ({
  map,
  firstStateAt: null,
  passthroughRequestedAt: null,
  passthroughAcceptedAt: null,
  loadAt: null,
  readyAt: null,
  warmAt: null,
  warmTypes: 0,
  warmSettledAt: null,
  objectsAt: null,
  matchAt: null,
  revealedAt: null,
  revealReason: null,
  firstBattleFrameAt: null,
  fadeStartedAt: null,
  fadeFinishedAt: null,
  fadeOutStartedAt: null,
  fadeOutFinishedAt: null,
  revealLoading: 0,
  curtainAt: null,
  curtainLiftedAt: null,
  transitions: [],
  transitionsOmitted: 0,
});

/**
 * `?hd-passthrough=`: comma list of category names, `all`, `none`, or a number. Default all: the HD renderer draws its
 * own effects, and native translucent effects would blend with the key colour.
 */
/** Line elements the command overlay layer redraws from the draw journal (`hd-cmd=1`). */
const COMMAND_LINE_FLAGS =
  RENDER_PASSTHROUGH.commandLines |
  RENDER_PASSTHROUGH.rallyLines |
  RENDER_PASSTHROUGH.waypointLines |
  RENDER_PASSTHROUGH.brackets;

/** YR EBolt::DrawAll (0x4C28FD..0x4C290B): PALETTE.PAL[10] electric blue vs PALETTE.PAL[5] electric yellow-gold. */
export const YR_BOLT_COLOR_DEFAULT: readonly [number, number, number] = [82, 80, 255];
export const YR_BOLT_COLOR_ALTERNATE: readonly [number, number, number] = [255, 255, 85];

export function parsePassthroughFlags(value: string | null): number {
  if (value === null || value === '') return RENDER_PASSTHROUGH_ALL;
  if (/^\d+$/.test(value)) return Number(value) & RENDER_PASSTHROUGH_ALL;
  if (value === 'all') return RENDER_PASSTHROUGH_ALL;
  let flags = 0;
  for (const name of value.split(',')) flags |= RENDER_PASSTHROUGH[name.trim() as keyof typeof RENDER_PASSTHROUGH] ?? 0;
  return flags;
}

/**
 * Rules types the native sidebar shows as on their way: being produced (its clock runs or is on hold), queued, or
 * finished and waiting to be placed or to leave its factory. The view loads their art now (LiveView.prepare), so it is
 * in when the object appears seconds later; before, a building was drawn as nothing for most of a second after it was
 * placed, until its atlas pages had loaded. Superweapons are not objects. The reader reports the cameos of the tab on
 * screen that are inside the strip, which is where a production is started from; one started without its cameo ever
 * being on screen is first heard of when its object appears, as before.
 */
export function sidebarUpcomingTypes(sidebar: GameRenderSidebar | null | undefined): string[] {
  const types: string[] = [];
  for (const cameo of sidebar?.cameos ?? []) {
    if (cameo.kind === 'super' || types.includes(cameo.id)) continue;
    if (cameo.progress !== null || cameo.ready || cameo.queued > 0) types.push(cameo.id);
  }
  return types;
}

/** What the speed telemetry reads from the bridge (speedTelemetry.ts `SpeedScene`); null outside a battle. */
export interface HdBridgeScene {
  map: string | null;
  objects: number;
  localObjects: number;
  hdShown: boolean;
  tier: number | null;
  hdFrames: number;
  /** Frame rate the shown view is held to right now (see PACE_RATES); null when nothing holds it. */
  pace: number | null;
}

/**
 * Stops the bridge when called; `toggle` switches between the HD view and the original picture (true: HD shown);
 * `scene` describes the running match for the speed telemetry.
 */
export type HdBridgeControl = (() => void) & {
  toggle(): boolean;
  scene(): HdBridgeScene | null;
  /** Last observed faction art family; retained while a modal hides battlefield state. */
  menuSide?(): number | null;
  /** A house of the running battle is defeated (playable country): the score page may follow soon. */
  matchEnding?(): boolean;
  /**
   * Serial of the native battle surface on screen (see `battleSerial`): changes when a battle starts, stays through
   * the original picture and the capacity fallback; null while no battle surface is shown or without the native host.
   */
  battle?(): number | null;
  /** Reuse the already sampled battle ownership without another state read. */
  battleActive?(): boolean;
  /** Only sampled when a frame interval is long, never in every pointer event. */
  activity?(): HdStallActivity | null;
  /** Called synchronously for a native picture before it can be painted. */
  frame(frame: VmFrame): void;
};

/**
 * Box (engine pixels around the object's position) holding the marks YR draws for a mobile object: health bar and
 * bracket top about 30 px above, rank chevrons and pips down to about 20 px below, group number at the left. Larger
 * than one object's marks; a neighbour's marks in it stay with the nearer object (frameShift.ts).
 */
const MOBILE_MARK_BOX = { left: -36, top: -46, right: 36, bottom: 26 } as const;

/** Whether two mark-shift region lists move the same pixels the same way (whole-pixel displacements). */
function sameShiftRegions(a: readonly FrameShiftRegion[], b: readonly FrameShiftRegion[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i]!,
      q = b[i]!;
    if (
      p.anchorX !== q.anchorX ||
      p.anchorY !== q.anchorY ||
      Math.round(p.dx) !== Math.round(q.dx) ||
      Math.round(p.dy) !== Math.round(q.dy) ||
      p.left !== q.left ||
      p.top !== q.top ||
      p.right !== q.right ||
      p.bottom !== q.bottom ||
      (p.paintOrder?.[0] ?? null) !== (q.paintOrder?.[0] ?? null) ||
      (p.paintOrder?.[1] ?? null) !== (q.paintOrder?.[1] ?? null) ||
      (p.sites?.length ?? -1) !== (q.sites?.length ?? -1)
    )
      return false;
    const sites = p.sites;
    if (sites)
      for (let k = 0; k < sites.length; k++) {
        const s = sites[k]!,
          t = q.sites![k]!;
        if (s.x !== t.x || s.y !== t.y || (s.width ?? 1) !== (t.width ?? 1) || (s.height ?? 1) !== (t.height ?? 1))
          return false;
      }
  }
  return true;
}
/** A larger shift (engine pixels) is a teleport or a stale picture: those marks stay where the game drew them. */
const MARK_SHIFT_LIMIT = 48;
/** Received states kept for the marks' picture frames, and the longest gap (logic frames) interpolated across. */
const MARK_STATE_HISTORY = 16;
const MARK_STATE_GAP = 6;
interface MarkPosition {
  x: number;
  y: number;
  z: number;
  sites?: readonly { x: number; y: number; width?: number; height?: number }[];
  paintOrder?: readonly [number, number];
}

export function startHdBridge(host: HdBridgeHost): HdBridgeControl {
  if (host.frameRenderer.backend !== 'WebGL2') {
    // Canvas 2D draws every frame opaque: neither the key nor the transparent rectangle could show the HD view.
    console.warn('[HD] the HD bridge needs the WebGL2 frame renderer; showing the original picture');
    return Object.assign(() => undefined, { toggle: () => false, scene: () => null, frame: () => undefined });
  }
  const params = new URLSearchParams(window.location.search);
  const canvas = document.createElement('canvas');
  canvas.id = 'hd-screen';
  Object.assign(canvas.style, {
    position: 'absolute',
    left: '0px',
    top: '0px',
    zIndex: '0',
    pointerEvents: 'none',
    display: 'none',
  });
  const screenStyle = { position: host.screen.style.position, zIndex: host.screen.style.zIndex };
  host.screen.style.position = 'relative';
  host.screen.style.zIndex = '1';
  host.screen.parentElement!.insertBefore(canvas, host.screen);

  let live: LiveView | null = null;
  let applyLiveMood: ((mode: MapMoodMode) => void) | null = null;
  let tuningPanel: { dispose(): void } | null = null;
  // YR draws rank marks through its shroud-lit buffer (0x70AA4F, blitter flags 0xE00), so the original blacks them
  // out under shroud, gap generator shroud included. Terrain passthrough skips the cell passes that write SHROUD.SHP
  // into that buffer, so the keyed picture's marks arrive at full brightness; their HD art takes the darkening of the
  // HD shroud at the same pixel instead. The post pass darkens linear light, so the display factor is about v^(1/2.2).
  const markLightAt = (x: number, y: number) => {
    const view = live;
    if (!view) return 1;
    const visibility = view.shroudVisibilityAt(x - (keyRect?.x ?? 0), y - (keyRect?.y ?? 0));
    return visibility >= 1 ? 1 : visibility <= 0 ? 0 : visibility ** (1 / 2.2);
  };
  host.frameRenderer.setMarkLight(markLightAt);
  /** Map names below are keys: lower-cased, without the extension (see `mapKey`). */
  let liveMap: string | null = null;
  /** Last snapshot pushed to `live`; readers return the identical object while nothing changed. */
  let pushed: GameRenderState | null = null;
  /** Real native publications waiting for their draw, never more than one state behind the newest receipt. */
  const nativeDrawQueue: { state: GameRenderState; receivedAt: number }[] = [];
  let loading: string | null = null;
  /** Maps whose HD view failed to load, with the time from which a load is tried again. */
  const failed = new Map<string, number>();
  /** Map of the latest snapshot (null outside a battle): decides whether full snapshots are worth polling for. */
  let stateMap: string | null = null;
  /** Logic frame of the latest snapshot; a smaller one on the same map means a new match started. */
  let stateFrame = 0;
  let hole: FrameRect | null = null;
  let polling = false;
  let pollFailed = false;
  let lastPollAt = -Infinity;
  let nativePollTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let enabled = true;
  let menuSide: number | null = null;
  let matchEnding = false;
  let ui: HdUi | null = null;
  let commandLayer: HdCommandOverlay | null = null;
  let stallMonitor: HdStallMonitor | null = null;
  let uiEnabled = params.get('hd-ui') === '1';
  let latestState: GameRenderState | null = null;
  let inBattle = false;
  /**
   * The map whose missing HD view was announced in this match, the logic frame at that moment, and until when the
   * notice stays on screen (Infinity until the logic frame moves on: see NOTICE_MS).
   */
  let fallback: { map: string; frame: number; until: number; whole?: boolean } | null = null;
  /** Map and newest logic frame of the match the reveal state below belongs to (kept while no snapshot arrives). */
  let matchMap: string | null = null;
  let matchFrame = 0;
  /** The view has replaced the original picture in the current match (see REVEAL_SETTLED_FRAMES). */
  let revealed = false;
  /** The match's snapshots have no objects yet: the game still loads the scenario. */
  let prematch = true;
  /** State history belongs to the installed view, surviving menus and restarts on the same map. */
  let viewHadState = false;
  let viewHadObjects = false;

  const applyHiddenPace = () => {
    if (!live) return;
    // Campaigns need not publish an empty state. A fresh hinted view can use the loading interval anyway, but a
    // reused view in menus cannot. A real battle surface ends fast preparation even before its state arrives.
    const emptyState = stateMap === liveMap && latestState?.objects.length === 0 && !viewHadObjects;
    // A menu dialog is interactive: it never gets the loading screen's pace (hdMenuWarm.ts).
    const menuPace = live.outOfSight && nativeDialogSurface && !nativeBattleSurface;
    const loadingPace = live.outOfSight && !nativeBattleSurface && !menuPace && (!viewHadState || emptyState);
    const battlePrepPace =
      live.outOfSight &&
      !loadingPace &&
      !menuPace &&
      nativeBattleSurface &&
      !nativeDialogSurface &&
      !revealed &&
      !recoveringState &&
      stateMap === liveMap &&
      stateFrame >= 1 &&
      !prematch;
    live.newArtPerFrame = loadingPace
      ? Infinity
      : battlePrepPace
        ? BATTLE_PREP_NEW_ART_PER_FRAME
        : HIDDEN_NEW_ART_PER_FRAME;
    live.hiddenUploadPixels =
      loadingPace || battlePrepPace ? LOADING_UPLOAD_PIXELS : menuPace ? MENU_UPLOAD_PIXELS : HIDDEN_UPLOAD_PIXELS;
    live.hiddenGpuBacklogMs = HIDDEN_GPU_BACKLOG_MS;
    live.hiddenWarmPace = loadingPace
      ? LOADING_WARM_PACE
      : menuPace
        ? MENU_WARM_PACE
        : battlePrepPace
          ? BATTLE_PREP_WARM_PACE
          : HIDDEN_WARM_PACE;
  };
  /** Whether the view of the current match was handed its remembered list (once per match). */
  let warmed = false;
  /** The sidebar's upcoming types as last handed to the current view (see sidebarUpcomingTypes). */
  let upcomingKey = '';
  /** Kinds of object of the current match, for the next one (hdWarmStore.ts), and the last frame they were read at. */
  const matchTypes = new Map<string, LiveWarmType>();
  let collectedAt = -Infinity;
  let hiddenTicks = 0;
  /** Frame-time safeguard of the shown view (null with ?hd-governor=0 and before a view exists). */
  let governor: QualityGovernor | null = null;
  /**
   * The size safeguard beside it (null with ?hd-governor=0 or ?hd-governor-res=0): a second governor over
   * RESOLUTION_STEPS, fed the same frames. It needs a longer run over budget than the quality governor, so the view's
   * cheaper passes are given up first; each judges by itself whether its steps help (a size step that does not is
   * taken back like a futile quality tier).
   */
  let sizeGovernor: QualityGovernor | null = null;
  let resolutionStep = 0;
  /** The size governor of a new view has not been started at the step its display asks for yet (see layout). */
  let governorSeeded = false;
  /** When the shown view drew its previous frame (null while it is not shown). */
  let shownAt: number | null = null;
  /** Frames the shown view has drawn (cumulative; the speed telemetry takes differences). */
  let shownFrames = 0;
  const paceMode = parseHdPace(params.get('hd-pace'));
  const bufferScale = parseHdScale(params.get('hd-scale'));
  const bufferMaxPixels = parseHdMaxPixels(params.get('hd-maxpx'));
  const native = host.vm.runtimeInfo?.backend === 'native';
  const menuWarm = params.get('hd-start-menu') !== '0';
  // Parse the renderer graph during native boot/menu time, without making a device or loading game art.
  const liveViewModule = native && menuWarm ? import('../../../../packages/hd-renderer/src/live/liveView') : null;
  void liveViewModule?.catch(() => undefined);
  let fadeStartedAt: number | null = null;
  let fadeFinished = false;
  /** Presentation only: the logical hole is closed while the last HD picture waits for and fades to the original. */
  let fadeOut: { rect: FrameRect; keyed: boolean; requestedAt: number; startedAt: number | null } | null = null;
  let nativeBattleSurface = false;
  let nativeMenuSurface = false;
  let nativeDialogSurface = false;
  /** Player input on the page: menu-time preparation yields to it (hdMenuWarm.ts). Disposed by stop(). */
  const menuInput = new MenuInputClock();
  let battleEpoch = 0;
  /**
   * Battles the native picture has entered (a battle-sized surface after a menu-sized one or none). Unlike battleEpoch,
   * a recovery to the original picture inside the battle keeps it: speed telemetry tells battles apart by it.
   */
  let battleSerial = 0;
  let preparationMap: string | null = null;
  let preparationAsking = false;
  let preparationAskedAt = -Infinity;
  let keyFrameAt: number | null = null;
  let hidePending: { at: number; reason: string } | null = null;
  let healthPending = false;
  let healthCheckedAt = -Infinity;
  let completeStateSerial = 0;
  let recoveringState = false;
  let recoveryOriginalFrameSeen = false;
  let presentation: HdBridgeTransition['to'] = 'original';
  /** Holds the shown view's frame rate (null with ?hd-pace=off: every display frame is drawn). */
  const pacer =
    paceMode.kind === 'off'
      ? null
      : new FramePacer({
          displayRefreshMs: host.displayRefreshMs,
          rates: paceMode.kind === 'fixed' ? [paceMode.rate] : PACE_RATES,
          sharedDrawingScheduler: !native,
          // A native game is its own process: on a display faster than 60 Hz its first level draws at least 60.
          fastestAtLeast: native && paceMode.kind === 'auto',
        });
  /** The game's counters at the last pace sample, with their own timestamp; null before one and after a gap. */
  let paceLast: { atMs: number; frame: number; waitMs: number | null } | null = null;
  let paceAsking = false;
  let paceAskedAt = -Infinity;
  let publishedTier: number | null = null;
  const publishTier = (tier: number | null) => {
    if (tier === publishedTier) return;
    publishedTier = tier;
    host.publishQuality?.(tier, live?.hd.qualityTiers ?? 0);
  };
  const hdShowing = () => enabled && revealed && !!hole && fadeFinished;
  const uiVisible = () => uiEnabled && hdShowing();
  const syncUiVisibility = () => {
    ui?.setEnabled(uiVisible());
    commandLayer?.setEnabled(hdShowing());
  };
  const storage = params.get('hd-start-cache') === '0' ? null : browserWarmStorage();
  const cacheBase = params.get('hd-start-cache') === '0' ? '/hd-cache/_uncached' : '/hd-cache';
  /** Layout the view was last shown with (this page load or an earlier one), see `layout`. */
  let shownLayout: HdShownLayout | null = readShownLayout(storage);
  /** An earlier match showed top-layer art: views get its pass before they are shown (see readTopEffects). */
  let topEffects = readTopEffects(storage);
  /** Guest frame size when the current view finished loading: the loading screen's video mode, as a key. */
  let loadingFrame: string | null = null;
  let timeline = emptyTimeline(null);
  const transitions: HdBridgeTransition[] = [];
  let transitionsOmitted = 0;
  const changePresentation = (to: HdBridgeTransition['to'], reason: string) => {
    if (to === presentation) return;
    const entry: HdBridgeTransition = {
      atMs: performance.now(),
      time: new Date().toISOString(),
      map: matchMap ?? stateMap,
      frame: stateFrame,
      from: presentation,
      to,
      reason,
    };
    // Repeated toggles cannot retain an unbounded history in a forgotten page.
    if (transitions.length < 512) transitions.push(entry);
    else transitionsOmitted++;
    presentation = to;
  };
  // This bridge is a development entry, but keep the measurement buffers and read-only probe surface under DEV
  // as well: production builds neither collect records nor gain a game-state console interface.
  const diagnostics = import.meta.env.DEV
    ? (() => {
        const counters: HdBridgeCounters = {
          distinctStates: 0,
          drawnFrames: 0,
          shownFrames: 0,
          firstDrawAtMs: null,
          firstShownDrawAtMs: null,
          lastStateAtMs: null,
          lastStateFrame: null,
          lastStateMap: null,
        };
        let previousState: string | null = null;
        let capture: HdBridgeCapture | null = null;
        const frameCapture = createWebGpuFrameCapture(({ atMs, shown }: { atMs: number; shown: boolean }) => {
          const rect = hole ?? keyRect;
          const nativeSize = host.frameSize();
          const state = combatSnapshot(pushed);
          if (!live || !rect || !nativeSize || !state) return null;
          return {
            backend: live.hd.renderer.backend,
            metadata: {
              frame: state.frame,
              drawAtMs: atMs,
              shown,
              nativeSize: { ...nativeSize },
              view: state.view,
              map: liveMap,
              rect: { ...rect },
              state,
              passthrough: { flags: passthroughRequest, keyed: !!keyRect, unsupported: passthroughUnsupported },
              interpolation: 'normal LiveView interpolation' as const,
            },
          };
        });
        const append = <T>(records: T[], record: T) => {
          if (records.length < CAPTURE_RECORDS) records.push(record);
          else if (capture) capture.truncated = true;
        };
        const snapshot = () => (capture ? structuredClone(capture) : null);
        return {
          state(state: GameRenderState | null) {
            const map = state?.map?.fileName?.replace(/\.[^.]+$/, '').toLowerCase() ?? null;
            const key = state && map ? `${map}:${state.frame}` : null;
            if (key !== null && key !== previousState && state && map) {
              const atMs = performance.now();
              counters.distinctStates++;
              counters.lastStateAtMs = atMs;
              counters.lastStateFrame = state.frame;
              counters.lastStateMap = map;
              if (capture && capture.endAtMs === null) {
                capture.distinctStates++;
                capture.endStateFrame = state.frame;
                capture.endStateMap = map;
                append(capture.deliveries, { atMs, frame: state.frame, map });
              }
            }
            previousState = key;
          },
          draw(shown: boolean) {
            const atMs = performance.now();
            counters.drawnFrames++;
            counters.firstDrawAtMs ??= atMs;
            if (shown) {
              counters.shownFrames++;
              counters.firstShownDrawAtMs ??= atMs;
            }
            if (capture && capture.endAtMs === null) {
              capture.drawnFrames++;
              if (shown) capture.shownFrames++;
              append(capture.draws, { atMs, frame: pushed?.frame ?? stateFrame, shown });
            }
            frameCapture.draw({ atMs, shown });
          },
          cancelFrameCapture: (reason: string) => frameCapture.cancel(reason),
          dispose: () => frameCapture.dispose(),
          reveal() {
            // A settled picture was rendered out of sight immediately before it became visible. Its completed
            // render counts once; the first-visible time belongs to reveal, not to the following display frame.
            counters.firstShownDrawAtMs ??= performance.now();
          },
          handle: {
            get enabled() {
              return enabled;
            },
            get shown() {
              return enabled && revealed && !!hole;
            },
            get state() {
              return latestState ? structuredClone(latestState) : null;
            },
            get combatState(): HdBridgeCombatState | null {
              // Observe the last delivered snapshot without copying map/object layers or issuing another RPC.
              // Detached copies keep diagnostics from changing the data consumed by the live renderer.
              return combatSnapshot(latestState);
            },
            get counters(): HdBridgeCounters {
              return { ...counters };
            },
            get capture(): HdBridgeCapture | null {
              return snapshot();
            },
            startCapture(): HdBridgeCapture {
              capture = {
                startAtMs: performance.now(),
                endAtMs: null,
                startStateFrame: counters.lastStateFrame,
                endStateFrame: counters.lastStateFrame,
                startStateMap: counters.lastStateMap,
                endStateMap: counters.lastStateMap,
                distinctStates: 0,
                drawnFrames: 0,
                shownFrames: 0,
                deliveries: [],
                draws: [],
                truncated: false,
              };
              return snapshot()!;
            },
            finishCapture(): HdBridgeCapture | null {
              if (capture && capture.endAtMs === null) capture.endAtMs = performance.now();
              return snapshot();
            },
            async captureNextDraw(timeoutMs = 10_000): Promise<HdBridgeDrawCapture> {
              const { metadata, ...image } = await frameCapture.request(timeoutMs);
              return { ...metadata, ...image };
            },
            getCommandState: () => host.vm.getCommandState(),
            getGamePerformance: () => host.vm.getGamePerformance(),
            getPointerState: () => host.vm.getPointerState(),
            getVmDiagnostics: () => host.vm.getDiagnostics('sample'),
          },
        };
      })()
    : null;
  let published: string | null = null;
  const publish = (text: string | null) => {
    if (text === published) return;
    published = text;
    host.publishStatus?.(text);
  };
  const preparationNotice = t('正在准备高清战场…');
  // The native launcher's recovery and terminal notices are deliberately in the owner's language.
  const recoveryNotice = '高清画面已暂停，正在恢复；您可以继续操作。';
  const starvedNotices: Record<HdStarvedKind, string> = {
    'too-large': t('本局战场过大，高清画面跟不上，继续显示原版画面'),
    busy: t('电脑当前太忙，高清画面跟不上，先显示原版画面，空闲后自动恢复'),
    behind: t('高清画面暂时跟不上，继续显示原版画面'),
  };
  const isStarvedNotice = (text: string | null) =>
    text === starvedNotices['too-large'] || text === starvedNotices.busy || text === starvedNotices.behind;
  /** Objects of the battle's latest complete state: a starved capture of a small match is not a too-large match. */
  let matchObjects = 0;
  const starvedNoticeFor = (health: NativeRenderHealth | undefined) =>
    starvedNotices[classifyStarvedCapture(health?.incompleteCause, matchObjects)];
  /** The notice of a starved capture found while the battle is prepared (see probeCaptureWhilePreparing). */
  let starvedPreparationNotice = starvedNotices.behind;
  /** Starved fallbacks of this match, and until when (performance.now()) the latest one keeps the original. */
  let starvedFallbacks = 0;
  let starvedHoldUntil = 0;
  /** After the hold, a health report found the capture calm (see STARVED_CALM_TRUNCATED_SHARE). */
  let starvedCalm = false;
  /** Health reports read since the latest starved fallback: when, and the cumulative publication counters. */
  let calmSamples: { at: number; mirrors: number; truncated: number }[] = [];
  /** A paused capture must still have delivered a complete state after its fallback. */
  let starvedStateSerial = 0;
  /** The newest complete state of a new logic frame (performance.now()), and since when none came later than the gap. */
  let lastNewStateAt: number | null = null;
  let lastNewStateFrame = -1;
  let steadyStatesSince: number | null = null;
  /** When the view was last revealed (performance.now()); null while it is not shown. */
  let revealedSince: number | null = null;
  const resetStarved = () => {
    starvedFallbacks = 0;
    starvedHoldUntil = 0;
    starvedCalm = false;
    calmSamples = [];
  };
  /** The notice of the current recovery: a read fault recovers, a starved capture says why it may not. */
  let recoveryText = recoveryNotice;
  /** The capture of this battle is starved (see CAPTURE_STARVED_MS) while the view has not been revealed yet. */
  let captureStarved = false;
  let awaitingRevealSince: number | null = null;
  /**
   * A dialog (save, load, options) came up during a capacity recovery: the battle after it may be another, lighter
   * one, so its capture is confirmed starved again before the notice returns (round 9e #10: loading a small save after
   * an oversized one showed the stale notice for about a second).
   */
  let capacityUnconfirmed = false;
  const isRecoveryNotice = (text: string | null) => text === recoveryNotice || isStarvedNotice(text);
  const clearFallback = () => {
    fallback = null;
    // A missing snapshot can clear a fallback while the actual battlefield still prepares.
    if (published !== preparationNotice && !isRecoveryNotice(published)) publish(null);
  };
  const awaitingReveal = () =>
    native && enabled && nativeBattleSurface && !nativeDialogSurface && !revealed && !fallback && !pollFailed;
  const syncPreparationNotice = () => {
    if (recoveringState) {
      const onBattle = enabled && nativeBattleSurface && !nativeDialogSurface && !fallback;
      if (onBattle && isStarvedNotice(recoveryText) && capacityUnconfirmed) {
        if (isRecoveryNotice(published)) publish(null);
        confirmCapacity();
      } else if (onBattle) publish(recoveryText);
      else if (isRecoveryNotice(published)) publish(null);
      return;
    }
    // An actual native battlefield, not an early map hint, owns this notice. It never covers play or replaces
    // a missing-cache/incomplete-art explanation, and a completed reveal does not reannounce on state gaps.
    const waiting = awaitingReveal();
    const notice = captureStarved ? starvedPreparationNotice : preparationNotice;
    if (waiting && (published === null || published === preparationNotice || isStarvedNotice(published)))
      publish(notice);
    else if (!waiting && (published === preparationNotice || isStarvedNotice(published))) publish(null);
  };
  // The production graph walker follows page.ts -> hdBridge.ts, so the import itself must be under DEV.
  if (import.meta.env.DEV && params.get('hd-ui') === '1') {
    void import('./hdUi')
      .then(({ startHdUi }) => {
        if (stopped) return;
        ui = startHdUi(host);
        syncUiVisibility();
        ui.update(latestState?.sidebar ?? null);
      })
      .catch((error) => console.warn('[HD] interface layer unavailable', error));
  }
  if (import.meta.env.DEV && params.get('hd-cmd') === '1') {
    void import('./hdCommandOverlay')
      .then(({ startHdCommandOverlay }) => {
        if (stopped) return;
        commandLayer = startHdCommandOverlay(host);
        commandLayer.setEnabled(hdShowing());
        commandLayer.update(latestState?.commandOverlay ?? null);
      })
      .catch((error) => console.warn('[HD] command overlay layer unavailable', error));
  }
  // The stall recorder and its development-server sink: like the interface layer, behind DEV so that neither the
  // recorder nor a request to the log route exists in a production build.
  if (import.meta.env.DEV) {
    void import('./hdStallMonitor')
      .then(({ startHdStallMonitor }) => {
        if (stopped) return;
        stallMonitor = startHdStallMonitor({
          match: () => ({ map: stateMap, frame: stateFrame, shown: revealed && !!hole }),
          activity: () => live?.activity() ?? null,
          publish: (count, longestMs) => host.publishStalls?.(count, longestMs),
        });
      })
      .catch((error) => console.warn('[HD] stall recorder unavailable', error));
  }
  let frame = 0;
  // Main-thread cost of the shown view's renders (cumulative; the frame-rate log reads differences once a second).
  const renderCost = { ms: 0, frames: 0 };
  let lastLayout = '';
  let appliedBuffer: HdShownLayout | null = null;
  let pendingBuffer: { key: string; since: number } | null = null;
  const passthroughFlags = parsePassthroughFlags(params.get('hd-passthrough'));
  /**
   * `hd-cmd=1` (development): the HD view draws the command overlays (drag band, placement grid, action / rally /
   * waypoint lines, building selection boxes) from the game's draw
   * journal and the game stops drawing them natively. The overlay flags are requested only while the journal reads
   * back valid, so an unreadable journal leaves the original drawing in place.
   */
  const commandOverlayWanted = import.meta.env.DEV && params.get('hd-cmd') === '1';
  /** `hd-cmd-lines=<flags>` (development) limits the line elements taken over, for A/B checks; default all. */
  const commandLineParam = params.get('hd-cmd-lines');
  const commandLineMask = /^\d+$/.test(commandLineParam ?? '') ? Number(commandLineParam) : COMMAND_LINE_FLAGS;
  /** `hd-cmd-bars=0` (development) leaves the health bars to the game, for A/B checks. */
  const commandBars = params.get('hd-cmd-bars') !== '0';
  /** `hd-hud-marks=0` (development) leaves the eight HUD-mark elements native, matching the pre-hud-marks baseline. */
  let hudMarksEnabled = params.get('hd-hud-marks') !== '0';
  let commandOverlayAlive = false;
  const wantedFlags = () => {
    const caps = commandOverlayAlive ? commandLayer?.capabilities() : null;
    if (!caps) return passthroughFlags;
    return (
      passthroughFlags |
      (caps.dragBand ? RENDER_PASSTHROUGH.dragBand : 0) |
      (caps.placement ? RENDER_PASSTHROUGH.placement : 0) |
      (caps.lines ? COMMAND_LINE_FLAGS & commandLineMask : 0) |
      (caps.marks && commandBars ? RENDER_PASSTHROUGH.healthBars : 0) |
      (hudMarksEnabled && caps.controlGroups ? RENDER_PASSTHROUGH.controlGroups : 0) |
      (hudMarksEnabled && caps.primaryLabel ? RENDER_PASSTHROUGH.primaryLabel : 0) |
      (hudMarksEnabled && caps.veterancy ? RENDER_PASSTHROUGH.veterancy : 0) |
      (hudMarksEnabled && caps.unitPips ? RENDER_PASSTHROUGH.unitPips : 0) |
      (hudMarksEnabled && caps.mindControlLines ? RENDER_PASSTHROUGH.mindControlLines : 0) |
      (hudMarksEnabled && caps.buildingGhost ? RENDER_PASSTHROUGH.buildingGhost : 0) |
      (hudMarksEnabled && caps.planningLines ? RENDER_PASSTHROUGH.planningLines : 0) |
      (hudMarksEnabled && caps.tacticalText ? RENDER_PASSTHROUGH.tacticalText : 0)
    );
  };
  /** Only the terrain category fills the tactical view with the key colour; without it no pixel could be keyed. */
  const keyable = (passthroughFlags & RENDER_PASSTHROUGH.terrain) !== 0;
  /** Guest passthrough state: requested flags (0 = off) and whether the game accepted them. */
  let passthroughRequest = 0;
  const passthroughUnsupported = passthroughFlags === 0;
  let passthroughInFlight = false;
  let passthroughConfirmed: number | null = null;
  let passthroughEverRequested = false;
  let passthroughRetryAt = 0;
  let passthroughSerial = 0;
  let passthroughAcceptedAt: number | null = null;
  /** Key rectangle kept for PASSTHROUGH_TRAIL_MS after switching off (see PASSTHROUGH_TRAIL_MS). */
  let keyRect: FrameRect | null = null;
  let keyUntil = 0;
  /** Battle picture last handed to the page, and the key of the mark shift last set for it (see updateMarkShift). */
  let shiftPicture: VmFrame | null = null;
  let shiftFrame: number | null = null;
  let shiftRegions: readonly FrameShiftRegion[] = [];
  /**
   * Engine positions of mobile objects in the most recent received states, oldest first. A picture can show a frame the
   * view has not been handed yet (nativeDrawQueue), so this follows every received state.
   */
  const markStates: {
    frame: number;
    view: { x: number; y: number };
    objects: Map<number, MarkPosition>;
    state?: GameRenderState;
  }[] = [];
  const noteMarkState = (state: GameRenderState) => {
    const last = markStates.at(-1);
    if (!state.view || last?.state === state) return;
    if (last && state.frame < last.frame) markStates.length = 0;
    const objects = new Map<number, MarkPosition>();
    for (const object of state.objects)
      if (object.kind !== 'building')
        objects.set(object.uid, {
          x: object.x,
          y: object.y,
          z: object.z,
          sites: object.markSites,
          paintOrder: object.renderOrder ? [object.renderOrder.layer, object.renderOrder.index] : undefined,
        });
    const entry = { frame: state.frame, view: { x: state.view.x, y: state.view.y }, objects, state };
    if (last?.frame === state.frame) markStates[markStates.length - 1] = entry;
    else markStates.push(entry);
    if (markStates.length > MARK_STATE_HISTORY) markStates.shift();
  };
  /** Engine positions and view at logic `frame`, linear between two received states; null when not covered. */
  const depictedAt = (frame: number) => {
    const after = markStates.findIndex((entry) => entry.frame >= frame);
    if (after < 0) return null;
    const b = markStates[after]!;
    if (b.frame === frame) return b;
    const a = after > 0 ? markStates[after - 1]! : null;
    if (!a || b.frame - a.frame > MARK_STATE_GAP) return null;
    const w = (frame - a.frame) / (b.frame - a.frame);
    const objects = new Map<number, MarkPosition>();
    for (const [uid, pa] of a.objects) {
      const pb = b.objects.get(uid);
      if (pb)
        objects.set(uid, {
          x: pa.x + (pb.x - pa.x) * w,
          y: pa.y + (pb.y - pa.y) * w,
          z: pa.z + (pb.z - pa.z) * w,
          sites: pa.sites,
          paintOrder: w < 0.5 ? pa.paintOrder : pb.paintOrder,
        });
    }
    return { view: { x: a.view.x + (b.view.x - a.view.x) * w, y: a.view.y + (b.view.y - a.view.y) * w }, objects };
  };
  /**
   * The game draws the marks of a mobile object (selection bracket, health bar, pips, rank, group number) around the
   * object's position in its own picture, which shows an older logic frame than the HD view presents (measured on
   * stage-1 test-bed tanks: the marks trailed the hull by 1.1 to 1.8 logic frames, up to 23 engine pixels on a cruising
   * Apocalypse tank, more while the camera scrolled). Each mark is moved by the distance between the object in that
   * picture's frame and the object as presented now (LiveView.presentedShifts), so marks and hull move as one, as in
   * the original picture. Called for every new picture before it is painted and after every HD frame; the picture is
   * drawn again at once when the shift changed, in the same display frame as the HD view. `?hd-mark-follow=0` keeps
   * every mark where the game drew it (A/B comparison).
   */
  const markFollow = params.get('hd-mark-follow') !== '0';
  /**
   * HD marks (health bars drawn by the command layer from the draw journal) are attached to the object as the view
   * presents it now: the layer moves a mark by the distance between this point and the screen point the game drew
   * the mark around, so bar and body move as one on every display frame, without rounding to engine pixels. Only
   * mobile objects are moved: the game draws a building's marks around a point of its own (measured 45 pixels below
   * the projected object position for a construction yard), and they must stay on the selection box, which is drawn
   * where the game put it. An object the view does not know also keeps the game's position.
   */
  const markOwners = new Map<number, { uid: number; x: number; y: number }>();
  let markOwnersState: GameRenderState | null = null;
  const syncMarkOwners = () => {
    const state = latestState;
    if (!state || !state.view) return null;
    if (state !== markOwnersState) {
      markOwnersState = state;
      markOwners.clear();
      for (const object of state.objects)
        if (object.kind !== 'building')
          markOwners.set(object.id, {
            uid: object.uid,
            x: ((object.x - object.y) * 30) / 256 - state.view.x,
            y: ((object.x + object.y) * 15) / 256 - (object.z * 15) / 104 - state.view.y,
          });
    }
    return state;
  };
  const presentedMarkPoint = (owner: number): { x: number; y: number } | null => {
    if (!live || !syncMarkOwners()) return null;
    const entry = markOwners.get(owner);
    const point = entry === undefined ? null : live.presentedPixel(entry.uid);
    const rect = keyRect;
    return point ? { x: point.x + (rect?.x ?? 0), y: point.y + (rect?.y ?? 0) } : null;
  };
  const presentedObjectShift = (owner: number): { dx: number; dy: number } | null => {
    if (!live || !syncMarkOwners()) return null;
    const entry = markOwners.get(owner);
    const point = entry === undefined ? null : live.presentedPixel(entry.uid);
    if (!entry || !point) return null;
    const dx = point.x - entry.x,
      dy = point.y - entry.y;
    return Math.hypot(dx, dy) <= MARK_SHIFT_LIMIT ? { dx, dy } : null;
  };
  const presentedPointShift = (x: number, y: number): { dx: number; dy: number } | null => {
    if (!live || !syncMarkOwners()) return null;
    const rect = keyRect;
    const tx = x - (rect?.x ?? 0),
      ty = y - (rect?.y ?? 0);
    let bestOwner = 0,
      bestDist = 28;
    for (const [owner, entry] of markOwners) {
      const dist = Math.hypot(entry.x - tx, entry.y - ty);
      if (dist < bestDist) {
        bestDist = dist;
        bestOwner = owner;
      }
    }
    return bestOwner ? presentedObjectShift(bestOwner) : null;
  };
  const commandPresentation = () => ({
    presented: markFollow ? presentedMarkPoint : null,
    objectShift: markFollow ? presentedObjectShift : null,
    pointShift: markFollow ? presentedPointShift : null,
    markLight: markLightAt,
    ghostSprite: live
      ? (type: string, frame: number, colorIndex: number) => live!.buildingGhostSprite(type, frame, colorIndex)
      : null,
    ghostRevision: live?.ghostRevision ?? 0,
  });
  const updateMarkShift = (redraw: boolean) => {
    const picture = shiftPicture;
    const depicted =
      markFollow && live && hole && keyRect && picture?.stateFrame !== undefined
        ? depictedAt(picture.stateFrame)
        : null;
    const shifts = depicted ? live!.presentedShifts(depicted) : null;
    const rect = keyRect;
    const regions =
      shifts && rect
        ? shifts
            .filter((shift) => Math.hypot(shift.dx, shift.dy) <= MARK_SHIFT_LIMIT)
            .map((shift) => ({
              anchorX: shift.x + rect.x,
              anchorY: shift.y + rect.y,
              ...MOBILE_MARK_BOX,
              sites: depicted?.objects.get(shift.uid)?.sites,
              paintOrder: depicted?.objects.get(shift.uid)?.paintOrder,
              dx: shift.dx,
              dy: shift.dy,
            }))
        : [];
    // Compared field by field with the regions last set (what a text key of them told apart), not through a text key:
    // with a few hundred units on screen that string was rebuilt every frame (perf8 allocation profile).
    const frame = regions.length ? picture!.stateFrame! : null;
    if (frame === shiftFrame && sameShiftRegions(regions, shiftRegions)) return;
    shiftFrame = frame;
    shiftRegions = regions;
    host.frameRenderer.setRegionShift(regions.length ? { stateFrame: picture!.stateFrame!, regions } : null);
    if (redraw) host.redrawPicture?.();
  };

  // The key programs are compiled now, not inside the frame that first shows the HD view.
  if (keyable && !passthroughUnsupported) host.frameRenderer.prepareTransparentKey();

  const requestPassthrough = (flags: number) => {
    if (flags && passthroughUnsupported) return;
    if (flags === passthroughRequest) {
      if (passthroughConfirmed === flags || passthroughInFlight || performance.now() < passthroughRetryAt) return;
    }
    passthroughRequest = flags;
    passthroughEverRequested = true;
    passthroughConfirmed = null;
    passthroughInFlight = true;
    passthroughAcceptedAt = null;
    keyFrameAt = null;
    const serial = ++passthroughSerial;
    const requestedTimeline = timeline;
    if (flags) requestedTimeline.passthroughRequestedAt ??= performance.now();
    if (!flags) keyUntil = performance.now() + PASSTHROUGH_TRAIL_MS;
    void host.vm.setTacticalPassthrough(flags).then(
      (accepted) => {
        if (stopped || serial !== passthroughSerial) return;
        passthroughInFlight = false;
        if (accepted) passthroughConfirmed = flags;
        if (flags && accepted) {
          passthroughAcceptedAt = performance.now();
          if (timeline === requestedTimeline) timeline.passthroughAcceptedAt ??= passthroughAcceptedAt;
        } else if (!accepted) {
          // Both routes return false while a runtime or mirror is not ready. Retain the desired flags and retry;
          // a rejected request may also have applied its write, so a later disable must still send zero.
          passthroughRetryAt = performance.now() + PASSTHROUGH_RETRY_MS;
        }
        if (!flags) keyUntil = performance.now() + PASSTHROUGH_TRAIL_MS;
        present();
      },
      () => {
        if (stopped || serial !== passthroughSerial) return;
        passthroughInFlight = false;
        passthroughRetryAt = performance.now() + PASSTHROUGH_RETRY_MS;
      },
    );
  };

  const finishFadeOut = () => {
    if (!fadeOut) return;
    fadeOut = null;
    timeline.fadeOutFinishedAt = performance.now();
    keyRect = null;
    keyUntil = 0;
    if (live) live.outOfSight = true;
  };

  /** Apply hole/key/canvas visibility without ever replacing the original with an incomplete scene. */
  const present = () => {
    const now = performance.now();
    if (
      fadeOut &&
      (fadeOut.startedAt === null
        ? now - fadeOut.requestedAt >= PASSTHROUGH_TRAIL_MS
        : now - fadeOut.startedAt >= CROSS_FADE_MS)
    )
      finishFadeOut();
    const keyedReady = passthroughAcceptedAt !== null && (keyFrameAt ?? -Infinity) >= passthroughAcceptedAt;
    const keyed = !!hole && fadeFinished && keyable && !passthroughUnsupported && keyedReady;
    if (keyed) keyRect = hole;
    const trailing = !hole && !fadeOut && !!keyRect && now < keyUntil;
    if (!keyed && !trailing) keyRect = null;
    const ghostKey = fadeOut && fadeOut.startedAt === null && fadeOut.keyed ? fadeOut.rect : null;
    const shownKey = keyRect ?? ghostKey;
    host.frameRenderer.setTransparentKey(shownKey ? { rect: shownKey, rgb565: RENDER_PASSTHROUGH_KEY_RGB565 } : null);
    // Fade the current original frame, never a screenshot. At its end an ordinary transparent rectangle keeps
    // HD visible until the first keyed native frame supplies the game's independent overlays.
    const opacity = fadeStartedAt === null ? 0 : Math.max(0, 1 - (now - fadeStartedAt) / CROSS_FADE_MS);
    host.frameRenderer.setOpacityRegion(
      fadeOut && fadeOut.startedAt !== null
        ? { rect: fadeOut.rect, opacity: Math.min(1, (now - fadeOut.startedAt) / CROSS_FADE_MS) }
        : hole && !keyRect && opacity > 0
          ? { rect: hole, opacity }
          : null,
    );
    host.frameRenderer.setTransparentRect(
      fadeOut && fadeOut.startedAt === null && !fadeOut.keyed
        ? fadeOut.rect
        : hole && !keyRect && opacity <= 0
          ? hole
          : null,
    );
    canvas.style.display = (hole || keyRect || fadeOut) && live ? 'block' : 'none';
    host.invalidate();
  };

  const setHole = (rect: FrameRect | null, reason = 'state-update') => {
    const next = enabled ? rect : null;
    if (!next) nativeDrawQueue.length = 0;
    if (JSON.stringify(next) === JSON.stringify(hole)) return;
    hole = next;
    changePresentation(next ? 'hd' : 'original', reason);
    syncUiVisibility();
    if (!hole) requestPassthrough(0);
    present();
  };

  const tacticalRect = (): FrameRect | null => {
    const size = host.frameSize();
    if (!size) return null;
    const override = params.get('hd-rect')?.split(',').map(Number);
    if (override?.length === 4 && override.every(Number.isFinite)) {
      const [x, y, width, height] = override as [number, number, number, number];
      return { x, y, width, height };
    }
    return { x: 0, y: 0, width: size.width - SIDEBAR_WIDTH, height: size.height - COMMAND_BAR_HEIGHT };
  };

  const showHd = (reason: string, fade = false) => {
    if (stopped || !enabled || nativeDialogSurface) return false;
    const rect = tacticalRect();
    if (!rect) return false;
    if (fade && passthroughFlags && passthroughConfirmed !== 0) {
      // Installing the validated passthrough patches with zero flags leaves every original pixel intact.
      // Unsupported runtimes and transient install failures must never begin a fade that could lose overlays.
      requestPassthrough(0);
      return false;
    }
    finishFadeOut();
    if (fade) {
      fadeStartedAt = performance.now();
      fadeFinished = false;
      timeline.fadeStartedAt = fadeStartedAt;
    }
    setHole(rect, reason);
    if (fadeFinished) requestPassthrough(wantedFlags());
    return true;
  };
  const hideForUnavailableState = (reason: string) => {
    if (!native) {
      setHole(null, reason);
      return;
    }
    if (hole || passthroughRequest) {
      hidePending ??= { at: performance.now(), reason };
      // A later explicit failure supersedes an earlier ordinary missing-publication wait.
      if (reason === 'state-reader-error' || reason === 'state-apply-error') hidePending.reason = reason;
    }
  };
  const recoverOriginal = (reason: string, notice = recoveryNotice) => {
    hidePending = null;
    recoveryText = notice;
    capacityUnconfirmed = false;
    if (native && nativeBattleSurface && !nativeDialogSurface && revealed && hole && live) {
      // Until the first unkeyed frame, queued keyed frames keep their key: the game's own overlays (a "game over"
      // banner, health bars, selection boxes) stay on the ghost instead of blinking out (seen live on XMP27T8,
      // 2026-11-13, when the whole rectangle was made transparent). Without a keyed picture the rectangle is.
      fadeOut = { rect: { ...hole }, keyed: !!keyRect, requestedAt: performance.now(), startedAt: null };
      timeline.fadeOutStartedAt = fadeOut.requestedAt;
      timeline.fadeOutFinishedAt = null;
      keyRect = null;
      keyUntil = 0;
    }
    setHole(null, reason);
    requestPassthrough(0);
    changePresentation('original', reason);
    if (!nativeBattleSurface || nativeDialogSurface || recoveringState) return;
    recoveringState = true;
    recoveryOriginalFrameSeen = false;
    // A read begun before the recovery can complete late with the old image. The next poll must own its state.
    battleEpoch++;
    latestState = null;
    pushed = null;
    stateMap = null;
    stateFrame = 0;
    revealed = false;
    fadeStartedAt = null;
    fadeFinished = false;
    ui?.update(null);
    if (live && !fadeOut) live.outOfSight = true;
    syncPreparationNotice();
  };
  const checkUnavailableState = (reason: string) => {
    const now = performance.now();
    if (reason === 'state-reader-error' || reason === 'state-apply-error') {
      recoverOriginal(reason);
      return;
    }
    const interval = revealed && hole && hidePending ? CAPTURE_STALL_PROBE_MS : STATE_HIDE_HOLD_MS;
    if (healthPending || now - healthCheckedAt < interval || recoveringState) return;
    readHealth(now, (health) => {
      const unreadableSince = health?.unreadableSinceEpochMs;
      // A late or incomplete capture is not an unreadable game. Keep the last complete scene drawing while
      // subscriptions catch up; only a confirmed persistent read fault, or a capture that has stopped catching up,
      // may replace it with the original.
      if (typeof unreadableSince === 'number' && sinceEpoch(unreadableSince) >= STATE_HIDE_HOLD_MS)
        recoverOriginal(reason);
      else if (captureStarvedNow(health, revealed && hole ? CAPTURE_STALL_SHOWN_MS : CAPTURE_STARVED_MS))
        recoverStarved(health);
    });
  };
  /** A starved capture: back to the live original, held there (see STARVED_HOLD_MS) with a notice naming its cause. */
  const recoverStarved = (health: NativeRenderHealth | undefined) => {
    const now = performance.now();
    if (revealedSince !== null && now - revealedSince >= STARVED_RESET_MS) starvedFallbacks = 0;
    starvedFallbacks++;
    starvedHoldUntil = now + starvedHoldMs(starvedFallbacks);
    starvedCalm = false;
    calmSamples = [];
    starvedStateSerial = completeStateSerial;
    recoverOriginal('capture-starved', starvedNoticeFor(health));
  };
  /** Complete states of new logic frames: the gaps between them say whether the stream would hold HD. */
  const noteNewState = (frame: number, now: number) => {
    if (frame === lastNewStateFrame) return;
    lastNewStateFrame = frame;
    if (lastNewStateAt === null || now - lastNewStateAt > STARVED_CALM_GAP_MS) steadyStatesSince = now;
    lastNewStateAt = now;
  };
  const statesSteady = (now: number) =>
    steadyStatesSince !== null &&
    lastNewStateAt !== null &&
    now - lastNewStateAt <= STARVED_CALM_GAP_MS &&
    now - steadyStatesSince >= STARVED_CALM_MS;
  /** Whether the capture has been calm over the last STARVED_CALM_MS (see STARVED_CALM_TRUNCATED_SHARE). */
  const captureCalm = (health: NativeRenderHealth | undefined, now: number) => {
    if (typeof health?.incompleteSinceEpochMs === 'number') return false;
    const mirrors = health?.mirrors,
      truncated = health?.truncatedMirrors;
    if (typeof mirrors !== 'number' || typeof truncated !== 'number')
      return !(
        typeof health?.lastTruncatedAtEpochMs === 'number' &&
        sinceEpoch(health.lastTruncatedAtEpochMs) < STARVED_CALM_MS
      );
    calmSamples.push({ at: now, mirrors, truncated });
    let base: { at: number; mirrors: number; truncated: number } | undefined;
    while (calmSamples.length > 1 && now - calmSamples[1]!.at >= STARVED_CALM_MS) calmSamples.shift();
    if (now - calmSamples[0]!.at >= STARVED_CALM_MS) base = calmSamples[0];
    if (!base) return false;
    if (mirrors === base.mirrors && truncated === base.truncated)
      return (
        completeStateSerial > starvedStateSerial &&
        !(
          typeof health?.lastTruncatedAtEpochMs === 'number' &&
          sinceEpoch(health.lastTruncatedAtEpochMs) < STARVED_CALM_MS
        )
      );
    if (mirrors <= base.mirrors || !statesSteady(now)) return false;
    return (truncated - base.truncated) / (mirrors - base.mirrors) <= STARVED_CALM_TRUNCATED_SHARE;
  };
  /**
   * Whether a starved fallback still keeps the original picture: during its hold, and after it until a health report
   * finds the capture calm (asked once a second). Without a health report the hold alone decides.
   */
  const starvedHolding = (now: number) => {
    if (!isStarvedNotice(recoveryText) || starvedCalm) return false;
    if (now < starvedHoldUntil) return true;
    if (typeof host.vm.getDiagnostics !== 'function') return false;
    if (!healthPending && now - healthCheckedAt >= CAPTURE_PROBE_MS)
      readHealth(
        now,
        (health) => {
          if (captureCalm(health, performance.now())) starvedCalm = true;
          else if (health?.incompleteCause && starvedNoticeFor(health) !== recoveryText) {
            recoveryText = starvedNoticeFor(health);
            syncPreparationNotice();
          }
        },
        false,
      );
    return true;
  };
  const sinceEpoch = (epochMs: number) => performance.timeOrigin + performance.now() - epochMs;
  const captureStarvedNow = (health: NativeRenderHealth | undefined, limit = CAPTURE_STARVED_MS) => {
    const incompleteSince = health?.incompleteSinceEpochMs;
    return typeof incompleteSince === 'number' && sinceEpoch(incompleteSince) >= limit;
  };
  /**
   * Read the native render health once (one at a time, at most HEALTH_TIMEOUT_MS) and hand it to `use` while the
   * same battle, without a newer complete state, is still on the native battlefield.
   */
  const readHealth = (now: number, use: (health: NativeRenderHealth | undefined) => void, sameState = true) => {
    if (typeof host.vm.getDiagnostics !== 'function') return;
    healthPending = true;
    healthCheckedAt = now;
    const epoch = battleEpoch;
    const serial = completeStateSerial;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('native health report timed out')), HEALTH_TIMEOUT_MS);
    });
    void Promise.race([host.vm.getDiagnostics('usage'), timeout])
      .then((diagnostics) => {
        if (
          stopped ||
          epoch !== battleEpoch ||
          (sameState && serial !== completeStateSerial) ||
          !enabled ||
          !nativeBattleSurface ||
          nativeDialogSurface
        )
          return;
        use(diagnostics.native?.renderHealth as NativeRenderHealth | undefined);
      })
      .catch(() => {
        // Session termination owns the game-closed notice. A failed diagnostic is not a mirror fault diagnosis.
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
        healthPending = false;
      });
  };
  /** After a dialog, a capacity recovery shows its notice again only once the health report still says starved. */
  const confirmCapacity = () => {
    const now = performance.now();
    if (healthPending || now - healthCheckedAt < CAPTURE_PROBE_MS) return;
    readHealth(now, (health) => {
      if (!captureStarvedNow(health) || !capacityUnconfirmed) return;
      capacityUnconfirmed = false;
      syncPreparationNotice();
    });
  };
  /** Before the first HD frame nothing is hidden, so the preparation notice asks after a starved capture itself. */
  const probeCaptureWhilePreparing = (now: number) => {
    if (!awaitingReveal() || recoveringState) {
      awaitingRevealSince = null;
      return;
    }
    awaitingRevealSince ??= now;
    if (healthPending || now - awaitingRevealSince < CAPTURE_STARVED_MS || now - healthCheckedAt < CAPTURE_PROBE_MS)
      return;
    readHealth(now, (health) => {
      const starved = captureStarvedNow(health);
      const notice = starved ? starvedNoticeFor(health) : starvedPreparationNotice;
      if (starved === captureStarved && notice === starvedPreparationNotice) return;
      captureStarved = starved;
      starvedPreparationNotice = notice;
      syncPreparationNotice();
    });
  };
  const onGameFrame = (picture: VmFrame) => {
    if (stopped) return;
    if (native) {
      nativeDialogSurface = picture.menuVisible === true;
      if (nativeDialogSurface) {
        // A dialog may load another battle: a starved capture is established again after it, for that battle, instead
        // of announcing the previous one's capacity notice over it (round 9e #10).
        captureStarved = false;
        awaitingRevealSince = null;
        if (recoveringState && isStarvedNotice(recoveryText)) capacityUnconfirmed = true;
        // Dialogs keep the battle's video mode. Their native background and
        // question text must be opaque immediately, without the missing-state
        // grace period or the keyed battlefield's trailing frame.
        hidePending = null;
        finishFadeOut();
        setHole(null, 'native-dialog-surface');
        if (passthroughEverRequested) requestPassthrough(0);
        keyRect = null;
        keyUntil = 0;
        present();
      }
      const battleSurface = picture.width > 800 || picture.height > 600;
      if (battleSurface) {
        if (!nativeBattleSurface) {
          finishFadeOut();
          battleEpoch++;
          battleSerial++;
          nativeDrawQueue.length = 0;
        }
        nativeMenuSurface = false;
        timeline.firstBattleFrameAt ??= performance.now();
        nativeBattleSurface = true;
      } else if (nativeBattleSurface && picture.width === 800 && picture.height === 600) {
        battleEpoch++;
        nativeBattleSurface = false;
        nativeMenuSurface = true;
        hidePending = null;
        recoveringState = false;
        recoveryOriginalFrameSeen = false;
        captureStarved = false;
        resetStarved();
        revealedSince = null;
        if (isRecoveryNotice(published)) publish(null);
        finishFadeOut();
        setHole(null, 'menu-video-mode');
        requestPassthrough(0);
        // This actual unkeyed menu picture has already replaced every trailing keyed battlefield frame.
        keyRect = null;
        keyUntil = 0;
        present();
        // A confirmed menu surface ends the match, including a short one whose successor has a larger frame
        // number. Keep GPU assets but never carry its revealed state or last pushed picture into another match.
        revealed = false;
        fadeStartedAt = null;
        fadeFinished = false;
        matchMap = null;
        matchFrame = 0;
        stateMap = null;
        stateFrame = 0;
        latestState = null;
        pushed = null;
        prematch = true;
        warmed = false;
        if (live) live.outOfSight = true;
        timeline = emptyTimeline(null);
        changePresentation('original', 'menu-video-mode');
      }
      syncPreparationNotice();
    }
    if (!picture.rgb565) return;
    shiftPicture = picture;
    updateMarkShift(false);
    const rect = tacticalRect();
    if (!rect) return;
    // Both runtimes acknowledge the configuration write before a rendered frame applies it. Keep the full HD
    // hole until an actual key pixel proves the switch; otherwise an older opaque frame briefly covers HD again.
    // Sparse game overlays may occupy a sample; the other positions stay key-coloured without scanning the frame.
    for (const y of [0.25, 0.5, 0.75]) {
      for (const x of [0.25, 0.5, 0.75]) {
        const px = Math.floor(rect.x + rect.width * x);
        const py = Math.floor(rect.y + rect.height * y);
        if (picture.rgb565[py * picture.width + px] === RENDER_PASSTHROUGH_KEY_RGB565) {
          if (passthroughRequest && passthroughAcceptedAt !== null) {
            keyFrameAt = performance.now();
            present();
          }
          return;
        }
      }
    }
    if (native && !passthroughRequest) {
      // This complete original frame supersedes queued keyed frames. Recoveries fade it over the frozen HD ghost.
      if (recoveringState && !nativeDialogSurface) recoveryOriginalFrameSeen = true;
      if (fadeOut) {
        if (performance.now() - fadeOut.requestedAt >= PASSTHROUGH_TRAIL_MS && fadeOut.startedAt === null)
          finishFadeOut();
        else fadeOut.startedAt ??= performance.now();
        present();
      }
      if (keyRect) {
        keyRect = null;
        keyUntil = 0;
        present();
      }
    }
  };

  /** `mapId` is the key; `mapName` is the game's own spelling, for the cache URL and for messages. */
  const load = (mapId: string, mapName: string) => {
    if (loading === mapId || performance.now() < (failed.get(mapId) ?? -Infinity)) return;
    loading = mapId;
    if (timeline.map !== mapId) timeline = emptyTimeline(mapId);
    timeline.loadAt ??= performance.now();
    const look = params.get('hd-look');
    const preset: LookPreset | undefined =
      look === 'faithful' || look === 'golden' || look === 'cinematic' ? look : undefined;
    const projectionDir = (params.get('hd-veh') === 'pages' ? VEHICLE_PAGES_DIR : params.get('hd-vproj'))
      ?.trim()
      .replace(/^\/+|\/+$/g, '');
    let tuningModule: typeof import('../../../../packages/hd-renderer/src/ra2/lush2Tuning') | null = null;
    let moodModule: typeof import('../../../../packages/hd-renderer/src/ra2/mapMood') | null = null;
    let applyViewMood: ((mode: MapMoodMode, resetLook?: boolean) => void) | null = null;
    void Promise.all([
      liveViewModule ?? import('../../../../packages/hd-renderer/src/live/liveView'),
      preset ? import('../../../../packages/hd-renderer/src/HdRenderer') : null,
      import('../../../../packages/hd-renderer/src/ra2/mapMood'),
      params.has('hd-tone') ? import('../../../../packages/hd-renderer/src/ra2/moistTone') : null,
      // The tuning panel is opt-in even though the owner look sets hd-tone=lush2: it reserves the backquote key and
      // can restore values saved in this browser, so the default look never depends on it.
      import.meta.env.DEV && params.get('hd-tune') === '1'
        ? import('../../../../packages/hd-renderer/src/ra2/lush2Tuning')
        : null,
    ])
      .then(async ([{ LiveView }, renderer, mood, tone, tuning]) => {
        tuningModule = tuning;
        moodModule = mood;
        // A stopped bridge must not create a GPU device for its detached canvas.
        if (stopped) return null;
        const timeOfDay = params.has('hd-time') ? Number(params.get('hd-time')) : undefined;
        // A preset's suggested hour stages day maps only: dusk and night maps keep their own [Lighting] hour.
        const dayHour = preset && renderer ? renderer.LOOK_PRESETS[preset].hour : undefined;
        const baseAlive = parseAliveParams(params, 'hd-alive');
        const view = await LiveView.create(canvas, {
          mapBase: `${cacheBase}/${encodeURIComponent(mapName)}`,
          libraryBase: `${cacheBase}/_library`,
          preloadDuringLoad: params.get('hd-start-preload') !== '0',
          visibleFirst: params.get('hd-start-visible') !== '0',
          // hd-evict=16gb (or <idle s>:<budget MiB>): drop HD library pages undrawn for a while (live/pageEviction.ts).
          pageEviction: parsePageEviction(params.get('hd-evict')),
          // hd-tier=16gb (or nomat,mip1,halfcap): the opt-in 16 GB look tier (live/lookTier.ts); never a default.
          lookTier: parseLookTier(params.get('hd-tier')),
          // Without hd-time, the map's own [Lighting] decides day, dusk or night (a preset's hour applies to day maps).
          ...(timeOfDay !== undefined ? { timeOfDay } : {}),
          ...(dayHour !== undefined ? { dayHour } : {}),
          ...parseWeatherParams(params, { weather: 'hd-weather', intensity: 'hd-weather-intensity' }),
          // Explicit faithful uses native envelopes. Omitted/unknown values keep the historical default garnish.
          effects:
            params.get('hd-fx') === 'enhanced'
              ? 'enhanced'
              : params.get('hd-fx') === 'faithful'
                ? 'native'
                : 'faithful',
          nativeDetail: params.get('hd-native-detail') === 'mirror' ? 'mirror' : 'ignore',
          // With terrain passthrough the game's own overlays (the mind-control link: native pixels, or the command
          // overlay's redraw under hd-cmd=1) stay on screen; the HD layer must not draw a second link beside them.
          nativeLinks: keyable && !passthroughUnsupported,
          // Development opt-in: retain the default effect cards unless explicitly selected.
          volumetricEffects: params.get('hd-fxvol') === 'ray' ? 'ray' : 'off',
          // Explicit water preset; unknown values retain the classic default.
          water: parseWaterStyle(params.get('hd-water')),
          // The shared parser requires alive-wind=1 in addition to the entry's cloud flag.
          alive: baseAlive,
          // hd-glints=off: leave out the engine's ore/gem glints; hd-sparkle=0..1: the HD star twinkle on crystals.
          ...(params.get('hd-glints') === 'off' ? { oreGlints: false } : {}),
          ...(params.has('hd-sparkle') && Number.isFinite(Number(params.get('hd-sparkle')))
            ? { crystalSparkle: Number(params.get('hd-sparkle')) }
            : {}),
          ...(params.get('hd-vlook') === 'remaster' ? { voxelLook: 'remaster' } : {}),
          ...(projectionDir && !/\.\.|[\\:]/.test(projectionDir)
            ? { voxelProjection: `${cacheBase}/${projectionDir}` }
            : {}),
        });
        const initialSettings = structuredClone(view.hd.settings);
        const toneStyle = tone ? tone.parseToneStyle(params.get('hd-tone')) : 'off';
        const mapLighting = () => view.world?.mapLight?.base ?? view.world?.cache?.manifest.lighting;
        applyViewMood = (mode: MapMoodMode, resetLook = false) => {
          if (preset && renderer) renderer.applyLookPreset(view.hd.settings, preset);
          else if (resetLook) Object.assign(view.hd.settings, structuredClone(initialSettings));
          const toneAlive = tone ? tone.applyMoistTone(view.hd.settings, view.theater, toneStyle) : null;
          const moodAlive = mood.applyMapMood(view.hd.settings, {
            theater: view.theater,
            lighting: mapLighting(),
            mode,
            enhancedLook: preset === 'cinematic' || preset === 'golden',
            toneStyle,
            baseAlive,
            toneAlive,
          });
          if (moodAlive) view.hd.setAlive(moodAlive);
          else if (resetLook) view.hd.setAlive(baseAlive);
          // hd-veh-display=legacy: baked vehicle pages as displayed before the display match (A/B reference).
          if (params.get('hd-veh-display') === 'legacy') view.hd.settings.vehiclePageDisplay = 'legacy';
          if (preset || tone || moodAlive || resetLook) view.hd.applySettings();
        };
        if (params.get('hd-veh-display') === 'legacy') view.hd.settings.vehiclePageDisplay = 'legacy';
        if (preset || tone || (activeMapMood === 'map' && view.theater === 'snow' && baseAlive.clouds)) {
          applyViewMood(activeMapMood, false);
        }
        if (topEffects) view.hd.enableTopEffects();
        // A watched view never waits for a pipeline compiler: what is new appears a few frames later instead of the
        // whole picture standing still (?hd-pipelines=sync keeps three's own behaviour).
        if (params.get('hd-pipelines') !== 'sync') view.hd.enableAsyncPipelines();
        return view;
      })
      .then((view) => {
        if (!view) return;
        // Stopped, or superseded by a load for another map while this one was in flight.
        if (stopped || loading !== mapId) return view.dispose();
        diagnostics?.cancelFrameCapture('HD view replaced');
        tuningPanel?.dispose();
        tuningPanel = null;
        live?.dispose();
        live = view;
        applyLiveMood = (mode: MapMoodMode) => applyViewMood?.(mode, true);
        if (tuningModule) {
          const baseAlive = parseAliveParams(params, 'hd-alive');
          const lushMood = moodModule?.mapMoodLush2(
            view.theater,
            view.world?.mapLight?.base ?? view.world?.cache?.manifest.lighting,
            activeMapMood,
          );
          const panel = tuningModule.mountLush2Tuning(
            canvas.parentElement!,
            view.hd,
            view.theater,
            activeMapMood === 'map' && view.theater === 'snow' ? { ...baseAlive, clouds: false, cloud: 0 } : baseAlive,
            () => host.screen.focus({ preventScroll: true }),
            undefined,
            lushMood ? { recommended: lushMood.values, mapping: lushMood.mapping } : undefined,
          );
          // Input was installed before this async view. Reserve by physical code at its forwarding entry,
          // rather than relying on registration order among window capture listeners.
          // The bridge exposes no native RA2/YR chat/text-entry signal; do not guess it from keystrokes (live skirmish:
          // Enter opens no chat line, so an Enter/Escape guess would wrongly block the toggle).
          setSessionShortcutCode('Backquote', true);
          tuningPanel = {
            dispose() {
              panel.dispose();
              setSessionShortcutCode('Backquote', false);
            },
          };
        }
        liveMap = mapId;
        viewHadState = stateMap === mapId && latestState !== null;
        viewHadObjects = viewHadState && !!latestState?.objects.length;
        failed.delete(mapId);
        pushed = null;
        nativeDrawQueue.length = 0;
        upcomingKey = '';
        lastLayout = '';
        appliedBuffer = null;
        pendingBuffer = null;
        governor =
          params.get('hd-governor') === '0'
            ? null
            : new QualityGovernor({
                tiers: view.hd.qualityTiers,
                budgetMs: FRAME_BUDGET_MS,
                overFactor: FRAME_BUDGET_MARGIN,
              });
        sizeGovernor =
          params.get('hd-governor') === '0' || params.get('hd-governor-res') === '0'
            ? null
            : new QualityGovernor({
                tiers: RESOLUTION_STEPS.length,
                budgetMs: FRAME_BUDGET_MS,
                overFactor: FRAME_BUDGET_MARGIN,
                // One step at a time (a jump to the last step would quarter the pixels at once), and only after the
                // quality governor had its chance.
                heavyFactor: 100,
                sustainSeconds: 6,
              });
        resolutionStep = 0;
        governorSeeded = false;
        // Out of sight until the match it is for has been drawn completely (see tick).
        view.outOfSight = true;
        applyHiddenPace();
        // Its first frame is drawn at once, whatever it reports before it has drawn anything.
        hiddenTicks = HIDDEN_IDLE_TICKS;
        revealed = false;
        warmed = false;
        if (timeline.map !== mapId) timeline = emptyTimeline(mapId);
        timeline.readyAt = performance.now();
        if (stateMap === null || (stateMap === mapId && latestState?.objects.length === 0)) {
          // Even an empty profile can prepare the map and generic passes before any starting units are known.
          const types = readWarmTypes(storage, mapId, view.theater) ?? [];
          view.warm(types);
          warmed = true;
          timeline.warmAt = performance.now();
          timeline.warmTypes = types.length;
        }
        const frameSize = host.frameSize();
        loadingFrame = frameSize ? `${frameSize.width}x${frameSize.height}` : null;
        if (fallback?.map === mapId) clearFallback();
        // Poll on the next animation frame instead of waiting out an earlier IDLE_POLL_MS interval.
        if (stateMap === mapId) lastPollAt = -Infinity;
        console.info(`[HD] live view ready for ${mapName}`);
      })
      .catch((error) => {
        if (stopped) return;
        failed.set(mapId, performance.now() + LOAD_RETRY_MS);
        console.warn(
          `[HD] no HD view for ${mapName}; trying again in ${LOAD_RETRY_MS / 1000} s or at the next match on it ` +
            `(build its cache with: pnpm hd:prepare -- --map ${mapName})`,
          error,
        );
        // Say so on screen while the match on this map is still the current one, once per match (not per retry).
        if (stateMap !== mapId || fallback?.map === mapId) return;
        // The loader's MapCacheMissingError: the map was never prepared, as opposed to a cache that fails to load.
        const missing = (error as { name?: unknown } | null)?.name === 'MapCacheMissingError';
        // A map without HD art stays in the original picture for the whole match: the notice stays as long (a play
        // package carries only some maps; 2026-11-24 the owner played one without noticing a 12 s notice).
        fallback = { map: mapId, frame: stateFrame, until: Infinity, whole: missing };
        if (enabled)
          publish(
            missing
              ? t('这张地图（{0}）没有高清素材：本局显示原版画面', mapName)
              : t('高清画面加载失败：地图 {0} 显示原版画面，稍后自动重试', mapName),
          );
      })
      .finally(() => {
        if (loading === mapId) loading = null;
      });
  };

  const prepareEarly = (now: number) => {
    const hintInterval = nativeDialogSurface || nativeMenuSurface ? 500 : 150;
    if (
      !enabled ||
      (!menuWarm && (nativeDialogSurface || nativeMenuSurface)) ||
      fadeOut ||
      stateMap !== null ||
      !host.vm.getRenderPreparation ||
      preparationAsking ||
      now - preparationAskedAt < hintInterval ||
      // Building a view is one long task: in a menu it waits for a pause after the last click or key.
      (nativeDialogSurface && !live && menuInput.pressedWithin(now))
    )
      return;
    preparationAskedAt = now;
    preparationAsking = true;
    void host.vm
      .getRenderPreparation()
      .then((hint) => {
        // A hint must not replace the canvas/device whose last picture is still the recovery ghost.
        if (stopped || !enabled || fadeOut || !hint || stateMap !== null) return;
        const name = hint.map.fileName.replace(/\.[^.]+$/, '');
        const key = name.toLowerCase();
        preparationMap = key;
        // A validated hint can still name the previous scenario. It only spends preparation work;
        // a real complete battle snapshot remains the sole authority for showing the view.
        if (liveMap !== key || !live) load(key, name);
      })
      .catch(() => undefined)
      .finally(() => {
        preparationAsking = false;
      });
  };

  const onState = (state: GameRenderState | null) => {
    // A reply that was already in flight when the bridge stopped belongs to a session being torn down.
    if (stopped) return;
    // A retained native mirror can outlive Abort/score's switch back to the menu video mode.
    if (nativeMenuSurface || nativeDialogSurface) state = null;
    if (state?.map && state.view) {
      completeStateSerial++;
      noteNewState(state.frame, performance.now());
      matchObjects = state.objects.length;
      // A complete state: the capture is keeping up again (the preparation notice says so on the next frame).
      captureStarved = false;
    }
    if (!state && native && nativeBattleSurface && !nativeDialogSurface && revealed && !recoveringState) {
      // Keep the complete battlefield and sidebar together, including their map identity and draw queue.
      // Null means no new coherent publication; it must not erase the last one or flash the original art.
      pollFailed = false;
      hideForUnavailableState('state-unavailable');
      return;
    }
    const receivedAt = performance.now();
    pollFailed = false;
    diagnostics?.state(state);
    if (state?.map) host.stateReceived?.(state.frame);
    latestState = state;
    inBattle = !!state?.map;
    ui?.update(state?.sidebar ?? null);
    commandOverlayAlive = commandOverlayWanted && !!state?.commandOverlay;
    if (commandLayer) {
      commandLayer.present(commandPresentation());
      commandLayer.update(state?.commandOverlay ?? null);
    }
    if (state?.sidebar && state.sidebar.side >= 0) menuSide = state.sidebar.side;
    // Only a battle's own houses decide; outside a battle (score page) the last value stands until the next battle.
    if (state?.map && state.houses) matchEnding = state.houses.some((house) => house.defeated === true);
    const mapName = state?.map?.fileName?.replace(/\.[^.]+$/, '') ?? null;
    const mapId = mapName?.toLowerCase() ?? null;
    // A new match on a map (coming from another map or from outside a battle, or the logic frame starting over) may
    // find a cache built since its last failed load; if not, it is told again that the original picture is shown.
    if (state && mapId && (mapId !== stateMap || state.frame < stateFrame)) {
      failed.delete(mapId);
      clearFallback();
    }
    // Another match (another map, or the logic frame starting over): its view, the same one when the map is the
    // same, starts out of sight again. A match that merely had no snapshot for a while (an in-game menu owned the
    // screen) goes on where it was: its view is complete, and hiding it would flash the original picture.
    if (state && mapId && (mapId !== matchMap || state.frame < matchFrame)) {
      const firstBattleFrameAt = matchMap === null ? timeline.firstBattleFrameAt : null;
      finishFadeOut();
      setHole(null, 'new-match');
      present();
      fadeStartedAt = null;
      fadeFinished = false;
      revealed = false;
      recoveringState = false;
      recoveryOriginalFrameSeen = false;
      resetStarved();
      revealedSince = null;
      if (isRecoveryNotice(published)) publish(null);
      warmed = false;
      matchTypes.clear();
      collectedAt = -Infinity;
      stallMonitor?.newMatch();
      if (live) {
        live.outOfSight = true;
        // Another match starts with everything; what it can afford shows once it is on screen.
        governor?.reset();
        sizeGovernor?.reset();
        resolutionStep = 0;
        governorSeeded = false;
        live.hd.setQualityTier(0);
      }
      pacer?.reset();
      paceLast = null;
      const prepared = timeline.map === mapId ? timeline : null;
      timeline = {
        ...emptyTimeline(mapId),
        loadAt: prepared?.loadAt ?? null,
        readyAt: prepared?.readyAt ?? null,
        warmAt: prepared?.warmAt ?? null,
        warmTypes: prepared?.warmTypes ?? 0,
        warmSettledAt: prepared?.warmSettledAt ?? null,
      };
      timeline.firstBattleFrameAt = firstBattleFrameAt;
      if (liveMap === mapId && live) timeline.readyAt ??= performance.now();
    }
    if (state && mapId) {
      timeline.firstStateAt ??= performance.now();
      matchMap = mapId;
      matchFrame = state.frame;
    }
    if (!mapId) clearFallback();
    stateMap = mapId;
    stateFrame = state?.frame ?? 0;
    if (live && mapId === liveMap && state) {
      viewHadState = true;
      if (state.objects.length) viewHadObjects = true;
      applyHiddenPace();
    }
    if (fallback && !fallback.whole && fallback.until === Infinity && stateFrame > fallback.frame)
      fallback.until = performance.now() + NOTICE_MS;
    if (!state || !mapId || !mapName || !state.view) {
      nativeDrawQueue.length = 0;
      hideForUnavailableState(
        !state ? 'state-unavailable' : !mapId || !mapName ? 'map-unavailable' : 'view-unavailable',
      );
      return;
    }
    hidePending = null;
    noteMarkState(state);
    if (liveMap !== mapId || !live) {
      setHole(null, 'view-preparing');
      load(mapId, mapName);
      return;
    }
    const now = performance.now();
    prematch = state.objects.length === 0;
    if (!prematch) timeline.objectsAt ??= now;
    if (state.frame > 0) timeline.matchAt ??= now;
    if (prematch && !revealed && !warmed) {
      // The scenario is still loading: hand the view what the last match on this map (or theater) showed.
      warmed = true;
      const types = readWarmTypes(storage, mapId, live.theater) ?? [];
      live.warm(types);
      timeline.warmAt = now;
      timeline.warmTypes = types.length;
    }
    // A match snapshot ends the preparation; before the match has objects, a prepared view keeps its list.
    if (state !== pushed && !(prematch && timeline.warmAt !== null && !revealed)) {
      if (native && enabled && revealed && fadeFinished && hole && !recoveringState) {
        const newest = nativeDrawQueue.at(-1);
        if (newest?.state !== state) {
          // A newer publication of one logic frame can still change its view, selection or discrete effects.
          if (newest?.state.frame === state.frame) nativeDrawQueue[nativeDrawQueue.length - 1] = { state, receivedAt };
          else nativeDrawQueue.push({ state, receivedAt });
          if (nativeDrawQueue.length > 2) nativeDrawQueue.shift();
        }
      } else {
        nativeDrawQueue.length = 0;
        live.push(toSnapshot(state));
        pushed = state;
      }
    }
    if (!topEffects && live.hd.topEffectsEnabled) {
      topEffects = true;
      writeTopEffects(storage);
    }
    const upcoming = sidebarUpcomingTypes(state.sidebar);
    if (upcoming.join() !== upcomingKey) {
      upcomingKey = upcoming.join();
      live.prepare(upcoming);
    }
    // Pre-decode ready building placement ghost crops so hovering the battlefield shows the HD ghost on frame 1.
    if (commandOverlayWanted && state.sidebar?.cameos.length) {
      const localHouse = state.houses.find((h) => h.index === state.localHouse);
      const scheme = localHouse?.colorIndex ?? 0;
      for (const cameo of state.sidebar.cameos)
        if (cameo.kind === 'building' && cameo.ready) live.buildingGhostSprite(cameo.id, 0, scheme);
    }
    // The opening is read at every snapshot: the starting units arrive in steps, and some are gone within seconds
    // (an MCV that deploys at once).
    if (
      !prematch &&
      state.frame <= WARM_COLLECT_UNTIL_FRAME &&
      (state.frame < WARM_COLLECT_FRAMES || state.frame - collectedAt >= WARM_COLLECT_FRAMES)
    ) {
      collectedAt = state.frame;
      let grew = false;
      for (const type of live.warmTypes()) {
        const key = warmTypeKey(type);
        if (matchTypes.has(key) || matchTypes.size >= WARM_TYPES_LIMIT) continue;
        matchTypes.set(key, type);
        grew = true;
      }
      if (grew) writeWarmTypes(storage, mapId, live.theater, [...matchTypes.values()]);
    }
    // A recovered snapshot resumes the same complete HD view without a second automatic fade.
    if (revealed) {
      showHd('state-restored');
    } else setHole(null, 'view-preparing');
  };

  /**
   * Whether the view draws out of sight this tick: it belongs to the current map and has not been shown in this
   * match. That is the time to fetch, build and compile, behind the game's loading screen or its original picture.
   */
  const preparing = () =>
    enabled &&
    !!live &&
    !revealed &&
    !pollFailed &&
    (stateMap !== null ? liveMap === stateMap : liveMap === preparationMap);

  /** Show the view once the match runs and the frame just drawn (and the ones before it) lacked nothing. */
  const reveal = (now: number) => {
    if (!live || !preparing() || prematch || stateFrame < 1 || !pushed) return;
    if (recoveringState && !recoveryOriginalFrameSeen) return;
    if (recoveringState && starvedHolding(now)) return;
    if (live.settledFrames < REVEAL_SETTLED_FRAMES) return;
    if (!live.localArtComplete) {
      if (latestState?.localHouse !== undefined && latestState.localHouse >= 0 && live.loadingArt() === 0)
        publish(t('高清素材不完整，继续显示原版画面'));
      return;
    }
    if (!showHd(recoveringState ? 'state-restored' : 'view-settled', true)) return;
    revealed = true;
    recoveringState = false;
    revealedSince = now;
    publish(null);
    live.outOfSight = false;
    timeline.revealedAt = now;
    timeline.revealReason = 'settled';
    timeline.revealLoading = live.loadingArt();
    diagnostics?.reveal();
  };

  /** Full snapshots are only worth their cost while the HD view can show them (null replies are cheap). */
  const pollInterval = () =>
    enabled && uiEnabled && ui && inBattle && !pollFailed && (liveMap !== stateMap || !live)
      ? 50
      : !enabled || pollFailed || (stateMap !== null && (liveMap !== stateMap || !live))
        ? IDLE_POLL_MS
        : // A view held below 60 frames a second needs no more snapshots than it draws frames: each one is read
          // on the emulator's thread.
          Math.max(ACTIVE_POLL_MS, pacer ? 1000 / pacer.rate - 2 : 0);

  const poll = (now: number) => {
    polling = true;
    lastPollAt = now;
    const epoch = battleEpoch;
    host.vm
      .getRenderState()
      .then(
        (state) => {
          if (epoch === battleEpoch) onState(state);
        },
        () => {
          if (stopped || epoch !== battleEpoch) return;
          pollFailed = true;
          latestState = null;
          nativeDrawQueue.length = 0;
          ui?.update(null);
          hideForUnavailableState('state-reader-error');
        },
      )
      .catch((error) => {
        if (stopped || epoch !== battleEpoch) return;
        pollFailed = true;
        latestState = null;
        nativeDrawQueue.length = 0;
        ui?.update(null);
        hideForUnavailableState('state-apply-error');
        console.warn('[HD] could not apply the render state', error);
      })
      .finally(() => {
        polling = false;
        if (native) scheduleNativePoll();
      });
  };

  /**
   * About once a second while the view is shown: what the game reached against what its speed setting asks for,
   * for the pacer. One request at a time; a VM that cannot answer leaves the pace where it is.
   */
  const samplePace = (now: number) => {
    if (!pacer || paceMode.kind !== 'auto' || paceAsking || now - paceAskedAt < PACE_SAMPLE_MS) return;
    if (typeof (native ? host.vm.getGamePerformance : host.vm.getDiagnostics) !== 'function') return;
    paceAsking = true;
    paceAskedAt = now;
    const request = native
      ? host.vm.getGamePerformance().then((game) => ({
          game,
          sampledAtMs: game?.sampledAtMs ?? now,
          running: !!game && game.status !== 'inactive',
          waitMs: null,
        }))
      : host.vm.getDiagnostics('usage').then((diagnostics) => ({
          game: diagnostics.game,
          sampledAtMs: diagnostics.sampledAtMs,
          running: diagnostics.phase === 'running',
          waitMs: diagnostics.usage?.guestWaitMs ?? null,
        }));
    request
      .then(
        (sample) => {
          if (stopped) return;
          const game = sample.game;
          // Frame 0 is the scenario still loading; outside a running battle there is no rate to judge.
          const running = sample.running && !!game && game.status !== 'inactive' && game.frame > 0;
          const previous = paceLast;
          paceLast = running ? { atMs: sample.sampledAtMs, frame: game.frame, waitMs: sample.waitMs } : null;
          if (!previous || !paceLast || !game || paceLast.frame < previous.frame) return;
          const intervalMs = paceLast.atMs - previous.atMs;
          // A window far longer than the period (a hidden tab, a stopped guest) is not one stretch of play.
          if (!(intervalMs > 0) || intervalMs > PACE_SAMPLE_MS * 3) return;
          pacer.sample({
            intervalMs,
            rate: ((paceLast.frame - previous.frame) * 1000) / intervalMs,
            targetRate: game.targetFps,
            idleShare:
              paceLast.waitMs !== null && previous.waitMs !== null
                ? Math.min(1, Math.max(0, (paceLast.waitMs - previous.waitMs) / intervalMs))
                : null,
          });
        },
        () => {
          paceLast = null;
        },
      )
      .finally(() => {
        paceAsking = false;
      });
  };

  // One request per draw interval drifts behind both the game and the display when timers round up or drawing
  // delays their turn. A shown native view gets a request opportunity between draws as well, so its asynchronous
  // reply can arrive before the next draw. The outstanding-request guard still bounds work to one RPC.
  const nativePollInterval = () =>
    !enabled
      ? IDLE_POLL_MS
      : hole
        ? Math.min(NATIVE_POLL_MS, (pacer?.pacedIntervalMs ?? NATIVE_POLL_MS) / 2)
        : NATIVE_POLL_MS;

  const scheduleNativePoll = () => {
    if (stopped || nativePollTimer !== null) return;
    const interval = nativePollInterval();
    // Count from the request's start, so decoding time does not add another
    // complete poll interval. The previous request has finished before scheduling.
    const delay = Math.max(0, lastPollAt + interval - performance.now());
    const timer = setTimeout(() => {
      if (nativePollTimer !== timer) return;
      nativePollTimer = null;
      if (stopped) return;
      const now = performance.now();
      // Timer delays are rounded by the browser. A callback already queued when an animation frame took its
      // turn must also respect the latest request's actual start, without overlapping or catching up in bursts.
      if (polling) return;
      if (now - lastPollAt < nativePollInterval()) {
        scheduleNativePoll();
        return;
      }
      poll(now);
      if (hole) samplePace(now);
    }, Math.ceil(delay));
    nativePollTimer = timer;
  };

  /**
   * The interval between two drawn frames as the frame-time safeguard should judge it. A view the pacer holds to
   * fewer frames than the safeguard's budget (30 a second while the game is behind, 55 on a 165 Hz display) is on
   * time when it keeps that pace: its intervals are scaled to the budget. The same applies to a display below
   * 60 Hz even when every refresh is drawn; its startup cadence is not a rendering deficit.
   */
  const judgedInterval = (intervalMs: number) => {
    const paced = pacer && pacer.stride > 1 ? pacer.pacedIntervalMs : (host.displayRefreshMs?.() ?? null);
    return paced !== null && paced > FRAME_BUDGET_MS ? (intervalMs * FRAME_BUDGET_MS) / paced : intervalMs;
  };

  /** One shown frame for both safeguards (the next layout applies a new size step). */
  const governFrame = (intervalMs: number) => {
    if (!live) return;
    const judged = judgedInterval(intervalMs);
    if (governor) live.hd.setQualityTier(governor.frame(judged));
    if (sizeGovernor) resolutionStep = sizeGovernor.frame(judged);
  };

  const layout = () => {
    const shown = hole ?? keyRect;
    // Out of sight the view is laid out as it will be shown, so its buffers and pipelines are the final ones.
    const rect = shown ?? (preparing() ? tacticalRect() : null);
    const size = host.frameSize();
    if (!rect || !size || !live) return;
    // Cover exactly the tactical rectangle of the (scaled) game canvas, on whole device pixels: the drawing buffer then
    // has one pixel per device pixel and the compositor shows it as it is. A CSS box that is a fraction of a device
    // pixel larger than its buffer would be resampled, which softens the whole picture.
    const box = devicePixelBox(host.screen, size, window.devicePixelRatio || 1, rect);
    const pixels = box.width * box.height;
    const fixedBudget = Math.min(
      Math.min(1, Math.sqrt(MAX_BUFFER_PIXELS / pixels)) * bufferScale,
      Math.sqrt(bufferMaxPixels / pixels),
    );
    if (sizeGovernor && !governorSeeded && shown) {
      // By display pixels before any frame is measured: start at the step that fits START_PIXELS.
      governorSeeded = true;
      resolutionStep = startResolutionStep(pixels * fixedBudget ** 2);
      sizeGovernor.reset(resolutionStep);
    }
    const budget = fixedBudget * RESOLUTION_STEPS[resolutionStep]!;
    let buffer: HdShownLayout = [
      Math.max(1, Math.round(box.width * budget)),
      Math.max(1, Math.round(box.height * budget)),
      rect.width,
      rect.height,
    ];
    // Behind the loading screen the game is still in the loading screen's video mode: a view laid out for it would
    // build its post passes for a size it is never shown at, and again when the match's first frame arrives. Until
    // the frame size changes (or the match runs), prepare for the layout of the last match instead.
    if (!shown && shownLayout && stateFrame < 1 && `${size.width}x${size.height}` === loadingFrame)
      buffer = shownLayout;
    // Follow the window immediately through CSS, retaining the current picture throughout a resize drag.
    Object.assign(canvas.style, box.style);
    const key = buffer.join();
    if (key === lastLayout) {
      pendingBuffer = null;
      // First reveal can reuse a size prepared out of sight; remember it even without a buffer allocation.
      if (shown && !buffer.every((value, index) => value === shownLayout?.[index])) {
        shownLayout = buffer;
        writeShownLayout(storage, buffer);
      }
      return;
    }
    // Only a display-size change waits. A new scene or game video mode needs the matching camera immediately,
    // and hidden preparation must compile at its target size before the picture is revealed.
    if (shown && appliedBuffer && buffer[2] === appliedBuffer[2] && buffer[3] === appliedBuffer[3]) {
      const now = performance.now();
      if (pendingBuffer?.key !== key) pendingBuffer = { key, since: now };
      if (now - pendingBuffer.since < 200) return;
    }
    pendingBuffer = null;
    lastLayout = key;
    appliedBuffer = buffer;
    // What the view is shown with is what the next loading screen prepares for.
    if (shown && !buffer.every((value, index) => value === shownLayout?.[index])) {
      shownLayout = buffer;
      writeShownLayout(storage, buffer);
    }
    live.resizePixels(...buffer);
  };

  const tick = (frameTime?: number) => {
    if (stopped) return;
    frame = requestAnimationFrame(tick);
    const now = performance.now();
    stallMonitor?.frame(now);
    prepareEarly(now);
    if (native) probeCaptureWhilePreparing(now);
    syncPreparationNotice();
    if (
      native &&
      enabled &&
      nativeBattleSurface &&
      !nativeDialogSurface &&
      revealed &&
      polling &&
      now - lastPollAt >= STATE_REQUEST_STALL_MS
    )
      checkUnavailableState('state-reader-timeout');
    if (hidePending && now - hidePending.at >= STATE_HIDE_HOLD_MS) {
      const reason = hidePending.reason;
      checkUnavailableState(reason);
    }
    if (hole && !fadeFinished && fadeStartedAt !== null) {
      if (now - fadeStartedAt >= CROSS_FADE_MS) {
        fadeFinished = true;
        timeline.fadeFinishedAt = now;
        syncUiVisibility();
        requestPassthrough(wantedFlags());
      }
      present();
    } else if (hole && fadeFinished) requestPassthrough(wantedFlags());
    else if (passthroughEverRequested && passthroughRequest === 0 && passthroughConfirmed !== 0) requestPassthrough(0);
    // Take a due native request before drawing can delay its timer. The independent timer still delivers states
    // without display callbacks or ready art; both paths share the same minimum interval and outstanding request.
    if (native && enabled && !polling && now - lastPollAt >= nativePollInterval()) {
      if (nativePollTimer !== null) clearTimeout(nativePollTimer);
      nativePollTimer = null;
      poll(performance.now());
      if (hole) samplePace(now);
    }
    if (!native && !polling && now - lastPollAt >= pollInterval()) poll(now);
    if (fadeOut) present();
    if (!hole && keyRect && now >= keyUntil) present();
    if (fallback && now >= fallback.until) publish(null);
    if (fadeOut) {
      // No draw or resize may clear/change the ghost's last image. Polling and logical recovery continue above.
      shownAt = null;
      publishTier(null);
    } else if (live && (hole || keyRect)) {
      // The display frame's own time is steady from frame to frame; the clock read inside the callback is not.
      const displayTime = typeof frameTime === 'number' ? frameTime : now;
      if (!pacer || pacer.due(displayTime)) {
        layout();
        // Frames of the shown view feed the safeguard: the interval between two of them is what the player sees. It
        // is taken between display frames, as the pacer takes it: a callback that runs a few ms late because the
        // main thread was busy is not a frame that reached the screen late.
        if (shownAt !== null) governFrame(displayTime - shownAt);
        shownAt = displayTime;
        if (native && enabled && revealed && fadeFinished && hole) {
          const next = nativeDrawQueue.shift();
          if (next) {
            // Preserve actual arrival time for LiveView interpolation instead of restarting it at this draw.
            try {
              live.push(toSnapshot(next.state), next.receivedAt);
              pushed = next.state;
            } catch (error) {
              nativeDrawQueue.length = 0;
              pollFailed = true;
              latestState = null;
              ui?.update(null);
              hideForUnavailableState('state-apply-error');
              console.warn('[HD] could not apply the render state', error);
            }
          }
        }
        const renderStart = performance.now();
        live.render();
        renderCost.ms += performance.now() - renderStart;
        renderCost.frames++;
        updateMarkShift(true);
        commandLayer?.present(commandPresentation());
        diagnostics?.draw(enabled && revealed && !!hole);
        shownFrames++;
        if (enabled && revealed && hole) host.presented?.(pushed?.frame ?? stateFrame);
        publishTier(live.hd.quality);
      }
      // Not while the view is being switched off (the key colour's trail): the game repaints its whole picture then.
      if (!native && hole) samplePace(now);
    } else if (live && preparing() && !(nativeDialogSurface && !nativeBattleSurface && menuInput.busy(now))) {
      // In a menu, a frame right after pointer or key input is the player's: preparation resumes after a pause.
      shownAt = null;
      publishTier(null);
      applyHiddenPace();
      // Draw out of sight: every frame while art is arriving or the match already runs, else now and then.
      const complete = live.settledFrames >= REVEAL_SETTLED_FRAMES;
      if (complete && timeline.warmAt !== null) timeline.warmSettledAt ??= now;
      if (!complete || stateFrame >= 1 || ++hiddenTicks >= HIDDEN_IDLE_TICKS) {
        hiddenTicks = 0;
        layout();
        live.render();
        diagnostics?.draw(false);
      }
      reveal(now);
    } else {
      shownAt = null;
      publishTier(null);
    }
  };
  frame = requestAnimationFrame(tick);
  if (native) poll(performance.now());

  // Console handle for A/B checks: __hdBridge.toggle() switches between the HD view and the original picture.
  let activeWaterLook = parseWaterStyle(params.get('hd-water'));
  let activeMapMood = parseMapMood(params.get('hd-mood'));
  const handle = {
    ...(import.meta.env.DEV
      ? {
          water: {
            get style() {
              return activeWaterLook;
            },
            set(value: WaterStyle) {
              if (stopped || !live) throw new Error('HD view is not ready');
              activeWaterLook = live.setWaterLook(parseWaterStyle(value));
              console.info('[HD water]', activeWaterLook);
              return activeWaterLook;
            },
            cycle() {
              return this.set(WATER_STYLES[(WATER_STYLES.indexOf(activeWaterLook) + 1) % WATER_STYLES.length]!);
            },
          },
          mood: {
            get mode() {
              return activeMapMood;
            },
            set(value: MapMoodMode) {
              if (stopped || !live || !applyLiveMood) throw new Error('HD view is not ready');
              activeMapMood = parseMapMood(value);
              applyLiveMood(activeMapMood);
              console.info('[HD mood]', activeMapMood);
              return activeMapMood;
            },
            toggle() {
              return this.set(activeMapMood === 'map' ? 'legacy' : 'map');
            },
          },
        }
      : {}),
    ...(diagnostics ? { diagnostics: diagnostics.handle } : {}),
    toggle() {
      if (stopped) return enabled;
      enabled = !enabled;
      nativeDrawQueue.length = 0;
      if (native && !polling) {
        if (nativePollTimer !== null) clearTimeout(nativePollTimer);
        nativePollTimer = null;
        scheduleNativePoll();
      }
      syncUiVisibility();
      if (!enabled) {
        hidePending = null;
        finishFadeOut();
        // Native preflight can already be enabled before a hole exists, so setHole(null) may be a no-op.
        requestPassthrough(0);
        setHole(null, 'commanded-toggle');
        changePresentation('original', 'commanded-toggle');
        present();
        // The original picture was asked for: nothing to explain.
        publish(null);
      }
      return enabled;
    },
    ui: {
      /** Last decoded command-overlay journal (`hd-cmd=1`) and whether its flags are being requested. */
      get commandOverlay() {
        return {
          alive: commandOverlayAlive,
          status: latestState?.commandOverlayStatus ?? null,
          requested: passthroughRequest,
          confirmed: passthroughConfirmed,
          journal: latestState?.commandOverlay ? structuredClone(latestState.commandOverlay) : null,
          /** Drawing cost and the mark groups of the command layer's last drawing. */
          layer: commandLayer?.stats() ?? null,
          /**
           * Per journalled mark owner: the screen point the game drew its marks around, the point computed from the
           * object's position in the same state, and the point the HD view presents it at now (measurements).
           */
          get marks() {
            const state = latestState;
            const seen = new Set<number>();
            const view = state?.view;
            return (state?.commandOverlay?.marks ?? []).flatMap((mark) => {
              if (seen.has(mark.owner)) return [];
              seen.add(mark.owner);
              const object = state!.objects.find((candidate) => candidate.id === mark.owner);
              return [
                {
                  owner: mark.owner,
                  uid: object?.uid ?? null,
                  kind: object?.kind ?? null,
                  type: object?.type ?? null,
                  frame: state!.frame,
                  anchor: mark.anchor ?? null,
                  state:
                    object && view
                      ? {
                          x: ((object.x - object.y) * 30) / 256 - view.x,
                          y: ((object.x + object.y) * 15) / 256 - (object.z * 15) / 104 - view.y,
                        }
                      : null,
                  presented: presentedMarkPoint(mark.owner),
                },
              ];
            });
          },
        };
      },
      /** Objects of the last state with their tactical-view pixel in that state (test drivers aim clicks with it). */
      get objects() {
        const state = latestState;
        const view = state?.view;
        if (!state || !view) return [];
        return state.objects.map((object) => ({
          id: object.id,
          uid: object.uid,
          kind: object.kind,
          type: object.type,
          owner: object.owner,
          x: Math.round(((object.x - object.y) * 30) / 256 - view.x),
          y: Math.round(((object.x + object.y) * 15) / 256 - (object.z * 15) / 104 - view.y),
        }));
      },
      get state() {
        // Return a detached copy so console/test drivers cannot mutate the live bridge's retained snapshot.
        return latestState?.sidebar ? structuredClone(latestState.sidebar) : null;
      },
      get enabled() {
        return uiVisible() && !!ui;
      },
      get hudMarks() {
        return hudMarksEnabled;
      },
      setHudMarks(on: boolean) {
        hudMarksEnabled = !!on;
        if (hole && fadeFinished) requestPassthrough(wantedFlags());
        return hudMarksEnabled;
      },
      toggle() {
        if (stopped) return false;
        uiEnabled = !uiEnabled;
        syncUiVisibility();
        return uiVisible() && !!ui;
      },
    },
    get live() {
      return live;
    },
    /** Presented frames that came more than 150 ms late, oldest first (the last 500; see hdStallMonitor.ts). */
    get stalls() {
      return stallMonitor?.entries() ?? [];
    },
    /** When the current match's view loaded, prepared and was shown (copy; see HdBridgeTimeline). */
    get timeline(): HdBridgeTimeline {
      return { ...timeline, transitions: structuredClone(transitions), transitionsOmitted };
    },
    /** What currently covers the tactical view; separate from whether a GPU view has finished preparing. */
    get presentation() {
      return {
        mode: presentation,
        recovering: recoveringState,
        recoveryOriginalFrameSeen,
        curtain: false,
        fading: !!hole && !fadeFinished && fadeStartedAt !== null,
        fadingOut: fadeOut !== null,
        hidePending: !!hidePending,
      };
    },
    /** Native overlay passthrough: requested guest flags (0 = off) and whether the key path is in use. */
    get passthrough() {
      return { flags: passthroughRequest, unsupported: passthroughUnsupported, keyed: !!keyRect };
    },
    /**
     * Frame pacing of the shown view: the mode asked for, the level in use (0 = fastest), the rate it holds the view
     * to and how many display frames lie between two drawn ones; null with ?hd-pace=off.
     */
    /** Cumulative main-thread milliseconds and count of shown-view renders since the bridge started. */
    get renderCost() {
      return { ms: renderCost.ms, frames: renderCost.frames };
    },
    /** The safeguard's tier and the share of the drawn size it keeps (RESOLUTION_STEPS); null without a governor. */
    get governor() {
      return governor
        ? { tier: governor.tier, phase: governor.phase, scale: RESOLUTION_STEPS[resolutionStep], size: sizeGovernor?.phase }
        : null;
    },
    get pace() {
      return pacer
        ? { mode: paceMode.kind, level: pacer.level, levels: pacer.levels, rate: pacer.rate, stride: pacer.stride }
        : null;
    },
  };
  const globals = window as unknown as { __hdBridge?: typeof handle };
  globals.__hdBridge = handle;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    menuInput.dispose();
    diagnostics?.dispose();
    cancelAnimationFrame(frame);
    if (nativePollTimer !== null) clearTimeout(nativePollTimer);
    nativePollTimer = null;
    clearFallback();
    publish(null);
    ui?.dispose();
    ui = null;
    commandLayer?.dispose();
    commandLayer = null;
    stallMonitor?.dispose();
    stallMonitor = null;
    latestState = null;
    nativeDrawQueue.length = 0;
    hidePending = null;
    finishFadeOut();
    changePresentation('original', 'bridge-stopped');
    if (passthroughEverRequested) void host.vm.setTacticalPassthrough(0).catch(() => undefined);
    // Pending polls, loads and passthrough replies check `stopped`; reset the rest so nothing refers to this session.
    passthroughRequest = 0;
    hole = null;
    keyRect = null;
    keyUntil = 0;
    liveMap = null;
    loading = null;
    stateMap = null;
    pushed = null;
    revealed = false;
    matchMap = null;
    matchTypes.clear();
    host.frameRenderer.setTransparentKey(null);
    host.frameRenderer.setRegionShift(null);
    host.frameRenderer.setTransparentRect(null);
    host.frameRenderer.setOpacityRegion(null);
    tuningPanel?.dispose();
    tuningPanel = null;
    host.frameRenderer.setMarkLight(null);
    applyLiveMood = null;
    live?.dispose();
    live = null;
    governor = null;
    sizeGovernor = null;
    publishTier(null);
    canvas.remove();
    host.screen.style.position = screenStyle.position;
    host.screen.style.zIndex = screenStyle.zIndex;
    if (globals.__hdBridge === handle) delete globals.__hdBridge;
  };
  const scene = (): HdBridgeScene | null => {
    const hdShown = !!live && !!hole;
    // A brief unavailable-state hold still shows the last drawn HD picture. Observation must follow the visible
    // surface, or original-picture callbacks compete with HD telemetry until the actual hole is removed.
    const state = latestState?.map ? latestState : hdShown ? pushed : null;
    if (stopped || !state?.map) return null;
    let localObjects = 0;
    for (const object of state.objects) if (object.owner === state.localHouse) localObjects++;
    return {
      map: state === latestState ? stateMap : liveMap,
      objects: state.objects.length,
      localObjects,
      hdShown,
      tier: hdShown ? live!.hd.quality : null,
      hdFrames: shownFrames,
      pace: hdShown && pacer ? pacer.rate : null,
    };
  };
  return Object.assign(stop, {
    toggle: () => handle.toggle(),
    scene,
    frame: onGameFrame,
    menuSide: () => menuSide,
    matchEnding: () => matchEnding,
    // A failed mirror does not turn a real battlefield into a menu or release its input confinement.
    battleActive: () => (inBattle || (native && nativeBattleSurface)) && !nativeDialogSurface,
    battle: () => (native && nativeBattleSurface && !stopped ? battleSerial : null),
    activity: () => live?.activity() ?? null,
  });
}

function toSnapshot(state: GameRenderState): LiveSnapshot {
  return {
    frame: state.frame,
    view: state.view,
    ...(state.nativeDetail !== undefined ? { nativeDetail: state.nativeDetail } : {}),
    houses: state.houses.map((house) => ({ index: house.index, colorIndex: house.colorIndex })),
    localHouse: state.localHouse,
    shroud: state.shroud,
    lighting: state.lighting,
    overlays: state.overlays,
    smudges: state.smudges,
    effects: state.effects && {
      // The view routes building layers separately; preserve native frame/alpha and attachment metadata.
      anims: state.effects.anims.filter((anim) => !anim.invisible && anim.frameCount > 0),
      ...(state.effects.voxelAnims
        ? {
            voxelAnims: state.effects.voxelAnims
              .filter((piece) => !piece.invisible)
              .map(({ id, uid, type, x, y, z, rotation, owner }) => ({
                id,
                uid,
                type,
                x,
                y,
                z,
                rotation: [...rotation] as [number, number, number, number],
                ...(owner >= 0 ? { owner } : {}),
              })),
          }
        : {}),
      bullets: state.effects.bullets
        .filter((bullet) => !bullet.inviso)
        .map(({ id, uid, x, y, z, type, frame, velocity, owner, ownerPalette, palette, colorScheme }) => ({
          id,
          uid,
          x,
          y,
          z,
          type,
          frame,
          velocity,
          ...(owner !== undefined ? { owner } : {}),
          ...(ownerPalette ? { ownerPalette } : {}),
          ...(palette ? { palette } : {}),
          ...(colorScheme !== undefined ? { colorScheme } : {}),
        })),
      lineTrails: state.effects.lineTrails,
      beams: [
        ...state.effects.lasers.map(({ source, target, innerColor, outerColor, thickness }) => ({
          source,
          target,
          kind: 'laser' as const,
          colour: innerColor,
          ...(outerColor ? { outerColor } : {}),
          ...(thickness !== undefined ? { thickness } : {}),
        })),
        // YR EBolt::DrawAll (0x4C28FD..0x4C290B) selects PALETTE.PAL[5] ([255, 255, 85], electric yellow-gold) when
        // AlternateColor (+0x2C) is set (CoilBolt, OPCoilBolt, AssaultBolt, ElectricBoltE) and PALETTE.PAL[10]
        // ([82, 80, 255], electric blue) when clear (SHK ElectricBolt, TTNK TankBolt), plus one white strand.
        ...state.effects.electricBolts.map(({ source, target, alternateColor, firer }) => ({
          source,
          target,
          kind: 'bolt' as const,
          colour: (alternateColor ? YR_BOLT_COLOR_ALTERNATE : YR_BOLT_COLOR_DEFAULT) as [number, number, number],
          ...(firer ? { firer: { ...firer } } : {}),
        })),
      ],
      radBeams: state.effects.radBeams,
      waves: state.effects.waves,
      mindControlLinks: state.effects.mindControlLinks,
      particleSystems: state.effects.particleSystems.map(
        ({ id, uid, behavesLike, x, y, z, type, lifetime, attachedTo, particles }) => ({
          id,
          uid,
          behaviour: behavesLike,
          x,
          y,
          z,
          ...(type ? { type } : {}),
          ...(lifetime !== undefined ? { lifetime } : {}),
          ...(attachedTo !== undefined ? { attachedTo: attachedTo ? { ...attachedTo } : null } : {}),
          ...(particles ? { particles } : {}),
        }),
      ),
    },
    objects: state.objects.map((object) => ({
      id: object.id,
      uid: object.uid,
      kind: object.kind,
      type: object.type,
      ...(object.imageType ? { imageType: object.imageType } : {}),
      ...(object.disguise ? { disguise: { ...object.disguise } } : {}),
      ...(object.nativeHidden !== undefined ? { nativeHidden: object.nativeHidden } : {}),
      ...(object.translucent !== undefined ? { translucent: object.translucent } : {}),
      ...(object.tint !== undefined
        ? { tint: { light: object.tint.light, ...(object.tint.add ? { add: [...object.tint.add] } : {}) } }
        : {}),
      ...(object.underlay !== undefined ? { underlay: { ...object.underlay } } : {}),
      ...(object.cargo !== undefined ? { cargo: { ...object.cargo } } : {}),
      owner: object.owner,
      x: object.x,
      y: object.y,
      z: object.z,
      facingRaw: object.facingRaw,
      ...(object.turretFacingRaw !== undefined ? { turretFacingRaw: object.turretFacingRaw } : {}),
      ...(object.turretIndex !== undefined ? { turretIndex: object.turretIndex } : {}),
      ...(object.spawnAway !== undefined ? { spawnAway: object.spawnAway } : {}),
      ...(object.buildState !== undefined ? { buildState: object.buildState } : {}),
      ...(object.buildupFrame !== undefined ? { buildupFrame: object.buildupFrame } : {}),
      ...(object.buildingFrame !== undefined ? { buildingFrame: object.buildingFrame } : {}),
      ...(object.buildingDamaged !== undefined ? { buildingDamaged: object.buildingDamaged } : {}),
      ...(object.contactUid !== undefined ? { contactUid: object.contactUid } : {}),
      ...(object.dock !== undefined ? { dock: object.dock } : {}),
      ...(object.unloading !== undefined ? { unloading: object.unloading } : {}),
      ...(object.activeAnim !== undefined ? { activeAnim: object.activeAnim } : {}),
      ...(object.infantrySequence !== undefined ? { infantrySequence: object.infantrySequence } : {}),
      ...(object.sequenceFrame !== undefined ? { sequenceFrame: object.sequenceFrame } : {}),
      ...(object.infantryDrawFacingRaw !== undefined ? { infantryDrawFacingRaw: object.infantryDrawFacingRaw } : {}),
      ...(object.renderOrder !== undefined ? { renderOrder: object.renderOrder } : {}),
      ...(object.tilt !== undefined ? { tilt: object.tilt } : {}),
      ...(object.shadow !== undefined ? { shadow: { ...object.shadow, normal: { ...object.shadow.normal } } } : {}),
      health: object.health,
      isSelected: object.isSelected,
    })),
  };
}
