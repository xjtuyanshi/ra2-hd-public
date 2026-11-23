import { describe, expect, it } from 'vitest';
import { yrScoreDialogUp } from '../../src/games/yr/hdMenus';
import { backdropScorePlan } from '../../src/ui/pages/game/hdMenuScore';
import { createEarlyScore, EARLY_SCORE_HINT_TTL_MS } from '../../src/ui/pages/game/hdMenuScoreEarly';
import type { MenuHint } from '../../src/vm86/menuSnapshot';

const SCORE_IDS = [1745, 1685, 1684, 1935, 1936];
const score = (dialogHwnd: number, controlIds: readonly number[] = SCORE_IDS): MenuHint => ({ dialogHwnd, controlIds });
const early = () => createEarlyScore(yrScoreDialogUp);

describe('yrScoreDialogUp', () => {
  it('knows the score dialog from the first controls it creates, and no other known dialog', () => {
    expect(yrScoreDialogUp(SCORE_IDS)).toBe(true);
    expect(yrScoreDialogUp([1745])).toBe(false);
    expect(yrScoreDialogUp([1935])).toBe(false);
    expect(yrScoreDialogUp([])).toBe(false);
    // Single-player menu, main menu and options carry neither id.
    expect(yrScoreDialogUp([1684, 1672, 1673, 1401, 1670, 1685, 1820])).toBe(false);
    expect(yrScoreDialogUp([1667, 1668, 1400, 1670, 1372, 1006, 1684])).toBe(false);
  });
});

describe('early score backdrop state machine', () => {
  it('stands for the score dialog from the hint on, while the snapshot still shows the previous dialog', () => {
    const state = early();
    state.reset(true);
    expect(state.pending(0)).toBeNull();
    state.hint(score(327780), 100);
    expect(state.pending(100)).toBe(327780);
    // The stale snapshot of ANOTHER dialog (262244) does not matter: it is not the pending window.
    state.snapshot(262244, 'single-player');
    expect(state.pending(150)).toBe(327780);
    expect(state.expecting).toBe(true);
  });

  it('hands over to the normal page when the late snapshot arrives and never covers it again', () => {
    const state = early();
    state.reset(true);
    state.hint(score(7), 0);
    // The complete snapshot of the same dialog identifies as the score page: the early backdrop stays until the
    // verified picture exists (the layer decides that), then the normal path draws the page.
    state.snapshot(7, 'score');
    expect(state.pending(10)).toBe(7);
    state.drawn(7, 'score');
    expect(state.pending(20)).toBeNull();
    expect(state.expecting).toBe(false);
    // Later hints for the settled window (a missed read, a snapshot gap) cannot re-arm it.
    state.hint(score(7), 30);
    expect(state.pending(30)).toBeNull();
    state.hint(null, 40);
    state.hint(score(7), 50);
    expect(state.pending(50)).toBeNull();
  });

  it('falls back at once when the dialog turns out to be something else', () => {
    const state = early();
    state.reset(true);
    state.hint(score(9), 0);
    expect(state.pending(1)).toBe(9);
    // (a) a complete snapshot of that window that is not the score dialog
    state.snapshot(9, 'single-player');
    expect(state.pending(2)).toBeNull();
    state.hint(score(9), 3);
    expect(state.pending(3)).toBeNull();
    // (b) a hint whose controls are not the score dialog's, for the same or another window
    state.hint(score(10), 4);
    expect(state.pending(4)).toBe(10);
    state.hint(score(10, [1684, 1672, 1673]), 5);
    expect(state.pending(5)).toBeNull();
    // (c) no dialog / unreadable
    state.hint(score(11), 6);
    expect(state.pending(6)).toBe(11);
    state.hint(null, 7);
    expect(state.pending(7)).toBeNull();
    // (d) a snapshot the HD layer does not know at all (null screen) rejects too
    state.hint(score(12), 8);
    state.snapshot(12, null);
    expect(state.pending(8)).toBeNull();
  });

  it('expires when hints stop arriving', () => {
    const state = early();
    state.reset(true);
    state.hint(score(5), 1000);
    expect(state.remaining(1000)).toBe(EARLY_SCORE_HINT_TTL_MS);
    expect(state.pending(1000 + EARLY_SCORE_HINT_TTL_MS)).toBe(5);
    expect(state.pending(1000 + EARLY_SCORE_HINT_TTL_MS + 1)).toBeNull();
    expect(state.remaining(1000 + EARLY_SCORE_HINT_TTL_MS + 1)).toBeNull();
    // A fresh hint renews it.
    state.hint(score(5), 1600);
    expect(state.pending(1900)).toBe(5);
  });

  it('is only armed after a battle was seen, and forgets everything when a match restarts', () => {
    const state = early();
    // Outside a battle->score sequence (ordinary menus) a hint never arms the backdrop.
    expect(state.expecting).toBe(false);
    state.hint(score(7), 0);
    expect(state.pending(0)).toBeNull();
    state.reset(true);
    state.hint(score(7), 10);
    expect(state.pending(10)).toBe(7);
    state.drawn(7, 'score');
    // Next match: the window handle may be reused by the next score dialog and must be early again.
    state.reset(true);
    expect(state.expecting).toBe(true);
    expect(state.pending(20)).toBeNull();
    state.hint(score(7), 30);
    expect(state.pending(30)).toBe(7);
    // A rejection does not survive the restart either.
    state.snapshot(7, 'quit');
    expect(state.pending(31)).toBeNull();
    state.reset(true);
    state.hint(score(7), 40);
    expect(state.pending(40)).toBe(7);
  });

  it('a dialog-changing input drops the pending backdrop but keeps the expectation of a score page', () => {
    const state = early();
    state.reset(true);
    state.hint(score(7), 0);
    state.reset(state.expecting);
    expect(state.pending(1)).toBeNull();
    expect(state.expecting).toBe(true);
    state.reset(false);
    state.hint(score(7), 2);
    expect(state.pending(2)).toBeNull();
  });
});

describe('backdrop-only score plan', () => {
  it('has no rows, texts or numbers, only the side', () => {
    const plan = backdropScorePlan('2');
    expect(plan.side).toBe('2');
    expect(plan.rows).toHaveLength(10);
    expect(plan.rows.every((drawn) => drawn === false)).toBe(true);
    expect(plan.ink.size).toBe(0);
    expect(plan.numbers.size).toBe(0);
  });
});
