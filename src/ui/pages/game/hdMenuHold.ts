/**
 * Hysteresis for the HD menu skin (hdMenus.ts).
 *
 * The skin is drawn from a verified native menu snapshot whose generation matches the native picture on screen. Every
 * native redraw (a highlight, a pressed plate, a caret, a combo list) advances that generation, and every activating
 * click or key withholds the snapshot until the dialog is observed again. Hiding the skin at each of those moments
 * showed the original picture for one or more polls: in Skirmish Setup every interaction flipped the screen between
 * the HD skin and the original menu (owner report, 2026-11-19). The last verified picture may instead stand in while a
 * fresh snapshot is fetched, for at most MENU_HOLD_MS; a different dialog then replaces it directly, and only a menu
 * that stays unverified for longer falls back to the original picture.
 */
export const MENU_HOLD_MS = 750;

export class MenuHold<T extends { width: number; height: number }> {
  private last: T | null = null;
  private since: number | null = null;

  /** `value` was verified and drawn: it is the picture a later uncertain moment may keep showing. */
  shown(value: T): void {
    this.last = value;
    this.since = null;
  }

  /** The last verified picture drawn, if any (the dialog an input landed on while a fresh snapshot is pending). */
  get lastShown(): T | null {
    return this.last;
  }

  /** The drawn picture is no longer verified (native redraw, activation, failed query): start the hold once. */
  begin(now: number): void {
    if (this.last && this.since === null) this.since = now;
  }

  /** The picture that may stand in at `now` for a frame of `width` x `height`, or null once the hold has run out. */
  standIn(now: number, width: number, height: number): T | null {
    const last = this.last;
    if (!last || this.since === null || now - this.since > MENU_HOLD_MS) return null;
    return last.width === width && last.height === height ? last : null;
  }

  /** Milliseconds until the current hold ends, or null without one. */
  remaining(now: number): number | null {
    return this.since === null ? null : Math.max(0, MENU_HOLD_MS - (now - this.since));
  }

  /** Leaving the menus (battle, disabled view, disposal): nothing may stand in afterwards. */
  clear(): void {
    this.last = null;
    this.since = null;
  }
}
