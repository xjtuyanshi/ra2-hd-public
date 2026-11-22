/**
 * Out-of-sight HD preparation while a native menu dialog is on screen (skirmish setup, score screen, …).
 *
 * The bridge prepares the next match's view as soon as the game names a map, which in a skirmish is while the player
 * is still in the menus. The loading-screen pace (100 ms of art per frame, every new kind at once, two upload strips)
 * is meant for a picture nobody interacts with; in a menu it kept the main thread busy in 150–400 ms tasks for about
 * 17 s after "Single Player" (owner's session play-TYz1tm, 2026-11-22 06:33:48–06:34:05: rAF 22/s, page 3–6 fps).
 * In a menu the preparation takes small slices and stops for a moment after any input, so a click or hover is
 * handled in the next frame; it catches up at full pace on the loading screen.
 */
export const MENU_WARM_PACE = { budgetMs: 4, maxGroups: 2, maxNew: 1 } as const;
/** Atlas-page pixels a menu frame may upload out of sight (a quarter of the in-match hidden pace). */
export const MENU_UPLOAD_PIXELS = 2 << 20;
/** No out-of-sight preparation frame for this long after a pointer, wheel or key event in a menu. */
export const MENU_INPUT_QUIET_MS = 250;
/** A view's construction (one long task) starts in a menu only after this long without a click or key. */
export const MENU_LOAD_QUIET_MS = 1500;

type ListenerTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>;

/** Last time the player interacted with the page: pointer, wheel or key, observed without consuming the event. */
export class MenuInputClock {
  private last = -Infinity;
  private lastPress = -Infinity;
  private readonly onMove = () => {
    this.last = performance.now();
  };
  private readonly onPress = () => {
    this.last = this.lastPress = performance.now();
  };

  constructor(private readonly target: ListenerTarget = window) {
    const options = { capture: true, passive: true } as const;
    target.addEventListener('pointermove', this.onMove, options);
    target.addEventListener('wheel', this.onMove, options);
    target.addEventListener('pointerdown', this.onPress, options);
    target.addEventListener('pointerup', this.onPress, options);
    target.addEventListener('keydown', this.onPress, options);
  }

  /** Whether any input (moves included) happened within `quietMs` before `now`. */
  busy(now: number, quietMs = MENU_INPUT_QUIET_MS): boolean {
    return now - this.last < quietMs;
  }

  /** Whether a click or key happened within `quietMs` before `now` (hover alone does not change dialogs). */
  pressedWithin(now: number, quietMs = MENU_LOAD_QUIET_MS): boolean {
    return now - this.lastPress < quietMs;
  }

  dispose(): void {
    const options = { capture: true } as const;
    this.target.removeEventListener('pointermove', this.onMove, options);
    this.target.removeEventListener('wheel', this.onMove, options);
    this.target.removeEventListener('pointerdown', this.onPress, options);
    this.target.removeEventListener('pointerup', this.onPress, options);
    this.target.removeEventListener('keydown', this.onPress, options);
  }
}
