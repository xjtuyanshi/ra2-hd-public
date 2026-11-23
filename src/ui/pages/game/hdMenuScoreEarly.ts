import type { MenuHint } from '../../../vm86/menuSnapshot';

/**
 * Early score backdrop (polish6). The HD score page needs a complete picture-paired menu snapshot of the score dialog,
 * which the native host only has after the game painted the dialog once (about 0.6 s after the dialog exists; until
 * then it keeps answering with the PREVIOUS dialog's snapshot). The host's live dialog state (`MenuHint`) knows the
 * dialog earlier. This state machine turns those hints into one decision: "the HD score backdrop may be drawn now for
 * dialog window H", and takes it back as soon as anything contradicts it:
 *
 *  - a hint that no longer shows a score dialog (another dialog, none, or one whose controls are not the score
 *    dialog's), or a hint that stops arriving (TTL): the backdrop goes within the next frame;
 *  - a complete snapshot of H that is not the score dialog: H is rejected for good;
 *  - the normal verified page of H was drawn: H is settled, the early backdrop never covers it again (the normal path
 *    owns the page, including its holds and fallbacks);
 *  - a new battle or a dialog-changing input: everything is forgotten (window handles can be reused).
 *
 * Owner: the HD menu layer (`startHdMenus`). It holds no timers, requests or buffers itself; the layer owns the hint
 * request cadence and the re-render timer and drops both in its own `dispose`.
 */
export const EARLY_SCORE_HINT_TTL_MS = 500;

export interface EarlyScore {
  /** A hint read at `now` (null: no dialog is up or the host cannot tell). */
  hint(hint: MenuHint | null, now: number): void;
  /**
   * A complete snapshot of dialog `dialogHwnd` was identified as `screen` (null: not a dialog the HD layer knows).
   * A non-score identification of the pending dialog rejects it.
   */
  snapshot(dialogHwnd: number, screen: string | null): void;
  /** The verified HD page of `dialogHwnd` (screen) was drawn by the normal path. */
  drawn(dialogHwnd: number, screen: string): void;
  /** The dialog window an early backdrop may stand for at `now`, or null. */
  pending(now: number): number | null;
  /** Milliseconds until the pending hint expires; null when nothing is pending. */
  remaining(now: number): number | null;
  /**
   * Whether hints are worth asking for: a battle was seen and no score page was drawn since. Outside that window the
   * score dialog cannot be next, so ordinary menus cost no extra host reads.
   */
  readonly expecting: boolean;
  /** A battle (re)started or a dialog-changing input was sent: forget hints, settled and rejected windows. */
  reset(expectScore: boolean): void;
}

export function createEarlyScore(
  isScoreDialog: (controlIds: readonly number[]) => boolean,
  ttlMs = EARLY_SCORE_HINT_TTL_MS,
): EarlyScore {
  let armed: { hwnd: number; at: number } | null = null;
  let settled: number | null = null;
  let rejected: number | null = null;
  let expecting = false;
  const closed = (hwnd: number) => hwnd === settled || hwnd === rejected;
  return {
    hint(hint, now) {
      // No information: take the early backdrop back, but keep what was learned about windows (a barrier or a missed
      // read must not let the early backdrop cover a page the normal path already drew).
      if (!hint) {
        armed = null;
        return;
      }
      if (hint.dialogHwnd !== settled) settled = null;
      if (hint.dialogHwnd !== rejected) rejected = null;
      armed =
        !closed(hint.dialogHwnd) && expecting && isScoreDialog(hint.controlIds)
          ? { hwnd: hint.dialogHwnd, at: now }
          : null;
    },
    snapshot(dialogHwnd, screen) {
      if (screen === 'score') return;
      if (armed?.hwnd === dialogHwnd) armed = null;
      rejected = dialogHwnd;
    },
    drawn(dialogHwnd, screen) {
      if (screen !== 'score') return;
      if (armed?.hwnd === dialogHwnd) armed = null;
      settled = dialogHwnd;
      expecting = false;
    },
    pending(now) {
      return armed && now - armed.at <= ttlMs && !closed(armed.hwnd) ? armed.hwnd : null;
    },
    remaining(now) {
      return armed && now - armed.at <= ttlMs ? Math.max(0, ttlMs - (now - armed.at)) : null;
    },
    get expecting() {
      return expecting;
    },
    reset(expectScore) {
      armed = settled = rejected = null;
      expecting = expectScore;
    },
  };
}
