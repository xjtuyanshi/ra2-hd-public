import type { GuestMemory } from '../vm86/win32';

/**
 * Native overlay passthrough for an external battlefield renderer (the HD remaster bridge). While a category is on,
 * the original game writes no pixels for that part of the world. Only the terrain category replaces pixels with the key
 * colour: with it on, the tactical surface starts every frame filled with the key colour instead of terrain, and
 * objects and effects left off are drawn onto that fill as usual. Without terrain, the native terrain stays and nothing
 * is key-coloured, so the page cannot key the frame and makes the whole tactical rectangle transparent instead, native
 * overlays included (docs/remaster/HD_BRIDGE.md). Drawing code that also maintains game state (selection
 * registration, visibility flags, effect lifetimes and list removal) keeps running with only its pixel output removed;
 * only code that keeps no simulation state is skipped. Skipped code can still touch draw caches, heap objects, timer
 * stamps or non-critical random streams, so the process is not byte-identical to a native run; each game's
 * implementation documents what its skipped code touches (YR: docs/remaster/research/tactical-passthrough.md). With
 * terrain on, the page makes exactly the key-coloured pixels transparent, so the external world shows through while
 * every native overlay the game draws on top (selection brackets, health bars, pips, band box, placement grid, target
 * lines, text, timers, ...) stays pixel-identical.
 * Categories are independent and switch while the game runs, taking effect at the game's next frame boundary; with all
 * off the patched code runs the original instructions.
 */
export const RENDER_PASSTHROUGH = {
  /** Terrain tiles, cliffs, ore/gems, walls, bridges and smudges (the cached terrain surface), key colour fill. */
  terrain: 1,
  /** Buildings (with their own animations), vehicles, infantry, aircraft, trees and their shadows. */
  objects: 2,
  /** Free-standing animations, particles, projectiles, lasers, electric bolts, waves and other effects. */
  effects: 4,
  /**
   * Command overlays, each independent and only meaningful with the draw journal (`journal` of the control): the
   * original's own pixels of that element are removed and the same drawing is published as journal records for the
   * host to redraw. Not part of `RENDER_PASSTHROUGH_ALL`, so existing "all" requests keep today's behaviour.
   */
  dragBand: 8,
  placement: 16,
  /** Lines from selected units to their move destination or attack target, with their end squares. */
  commandLines: 32,
  /** Rally-point lines of selected buildings. */
  rallyLines: 64,
  /** Waypoint path lines (their node marks and numbers stay native). */
  waypointLines: 128,
  /** Selection box lines of buildings. */
  brackets: 256,
  /** Health bars: the frame and health ticks of mobile objects and the health pip row of buildings. */
  healthBars: 512,
  /** Control-group number box, outline and digit of grouped objects. */
  controlGroups: 1024,
  /** Primary-factory label box, outline and localized text on buildings. */
  primaryLabel: 2048,
  /** Veterancy / rank chevrons of veteran and elite objects. */
  veterancy: 4096,
  /** Passenger, garrison, ammo and special-state pips of objects. */
  unitPips: 8192,
  /** Mind-control link wave arcs and end squares. */
  mindControlLines: 16384,
  /** Translucent building sprite preview shown while placing a building. */
  buildingGhost: 32768,
  /** Hold-Z planning paths, persistent guard/attack-move lines, and waypoint badges/numbers. */
  planningLines: 65536,
  /** Countdown timers (`S_TIMER`), EVA/chat/system message lines (`S_MSG`), and tactical banner/beacon bitmap text. */
  tacticalText: 131072,
} as const;

export const RENDER_PASSTHROUGH_ALL =
  RENDER_PASSTHROUGH.terrain | RENDER_PASSTHROUGH.objects | RENDER_PASSTHROUGH.effects;
export const RENDER_PASSTHROUGH_OVERLAYS =
  RENDER_PASSTHROUGH.dragBand |
  RENDER_PASSTHROUGH.placement |
  RENDER_PASSTHROUGH.commandLines |
  RENDER_PASSTHROUGH.rallyLines |
  RENDER_PASSTHROUGH.waypointLines |
  RENDER_PASSTHROUGH.brackets |
  RENDER_PASSTHROUGH.healthBars |
  RENDER_PASSTHROUGH.controlGroups |
  RENDER_PASSTHROUGH.primaryLabel |
  RENDER_PASSTHROUGH.veterancy |
  RENDER_PASSTHROUGH.unitPips |
  RENDER_PASSTHROUGH.mindControlLines |
  RENDER_PASSTHROUGH.buildingGhost |
  RENDER_PASSTHROUGH.planningLines |
  RENDER_PASSTHROUGH.tacticalText;
export const RENDER_PASSTHROUGH_SUPPORTED = RENDER_PASSTHROUGH_ALL | RENDER_PASSTHROUGH_OVERLAYS;

/**
 * Key colour as the RGB565 value written into the 16-bit tactical surface: pure magenta (248, 0, 248 before bit
 * replication, i.e. 255, 0, 255 once expanded), a value no palette or overlay of the supported games produces in
 * practice. The page compares packed values exactly, so no other colour can match.
 */
export const RENDER_PASSTHROUGH_KEY_RGB565 = 0xf81f;

/** Diagnostic counters kept by the guest stubs; names are the game module's gate names. */
export interface RenderPassthroughStats {
  /** Categories last requested through `set`. */
  readonly flags: number;
  /** Categories in effect: those the guest latched at its last frame boundary (equal to `flags` once it rendered). */
  readonly applied: number;
  readonly counters: Readonly<Record<string, number>>;
}

export interface RenderPassthroughControl {
  /** Categories this executable supports (subset of RENDER_PASSTHROUGH_SUPPORTED). */
  readonly supported: number;
  readonly keyRgb565: number;
  /** Guest address of the configuration/data page (diagnostics; layout in src/games/shared/guestGates.ts). */
  readonly configAddress: number;
  /**
   * Request category flags; the guest applies them at its next frame boundary (with a full repaint of the tactical
   * view). False when the flags cannot be applied.
   */
  set(memory: GuestMemory, flags: number): boolean;
  /**
   * Request one full repaint of the tactical view at the next frame boundary without changing the categories. A host
   * that attaches to a game another client drove uses it: that client's terrain passthrough skipped the game's own
   * terrain-cache maintenance, and a disconnect that restores the original entry sites does not repaint, so the
   * original picture would otherwise copy the stale cache (key colour, or terrain from another view position) until
   * the game itself redraws everything. Optional; false when the request cannot be made.
   */
  repaint?(memory: GuestMemory): boolean;
  read(memory: GuestMemory): RenderPassthroughStats;
  /** Guest block of the draw-argument journal (see src/games/shared/guestGates.ts), when the game installed one. */
  readonly journal?: { readonly address: number; readonly size: number };
}

/**
 * Game-side installer signature, implemented by a game module (GameRuntimeHooks.prepareRenderPassthrough loads it on
 * demand in development builds and calls it): install the (inert) patches before the entry point runs. `reserve` hands
 * out zero-filled guest RAM that nothing else uses (the host takes it from the top of guest memory), aligned as
 * requested. Returns null, leaving the image untouched, when it does not match every documented original byte.
 */
export type PrepareRenderPassthrough = (
  memory: GuestMemory,
  reserve: (size: number, alignment?: number) => number,
) => RenderPassthroughControl | null;
