import { describe, expect, it } from 'vitest';
import { MENU_HOLD_MS, MenuHold } from '../../src/ui/pages/game/hdMenuHold';

const menu = (generation: number, width = 800, height = 600) => ({ generation, width, height });

/**
 * Frame-by-frame model of hdMenus.ts render(): a frame shows the HD skin when its snapshot is verified for the native
 * picture on screen, or when the hold lets the last verified picture stand in. Each interaction redraws the native
 * menu (new generation) and is verified again when the next snapshot arrives `latency` ms later.
 */
function originalFrames(interactions: number, latency: number) {
  const hold = new MenuHold<ReturnType<typeof menu>>();
  let verified: ReturnType<typeof menu> | null = menu(1);
  let original = 0;
  let pendingUntil = -1;
  let generation = 1;
  for (let t = 0, frame = 0; frame < interactions * 60; frame++, t += 1000 / 60) {
    if (frame % 60 === 10) {
      generation++;
      verified = null; // the native picture changed; the snapshot in hand no longer matches it
      pendingUntil = t + latency;
    }
    if (verified === null && t >= pendingUntil) verified = menu(generation);
    if (verified) hold.shown(verified);
    else hold.begin(t);
    if (!(verified ?? hold.standIn(t, 800, 600))) original++;
  }
  return original;
}

describe('HD menu hold', () => {
  it('keeps the HD skin through 20 interactions whose snapshot arrives within the hold', () => {
    expect(originalFrames(20, 120)).toBe(0);
    expect(originalFrames(20, MENU_HOLD_MS - 20)).toBe(0);
  });

  it('falls back to the original picture only when the menu stays unverified past the hold', () => {
    const hold = new MenuHold<ReturnType<typeof menu>>();
    hold.shown(menu(1));
    hold.begin(1000);
    expect(hold.standIn(1000 + MENU_HOLD_MS, 800, 600)).toEqual(menu(1));
    expect(hold.standIn(1001 + MENU_HOLD_MS, 800, 600)).toBeNull();
    expect(originalFrames(3, MENU_HOLD_MS + 200)).toBeGreaterThan(0);
  });

  it('never stands in across a resize, before the first verified picture, or after leaving the menus', () => {
    const hold = new MenuHold<ReturnType<typeof menu>>();
    hold.begin(0);
    expect(hold.standIn(1, 800, 600)).toBeNull();
    hold.shown(menu(2));
    hold.begin(10);
    expect(hold.standIn(20, 1024, 768)).toBeNull();
    expect(hold.remaining(20)).toBe(MENU_HOLD_MS - 10);
    hold.clear();
    expect(hold.standIn(30, 800, 600)).toBeNull();
    expect(hold.remaining(30)).toBeNull();
  });

  it('starts the hold once: repeated redraws do not extend it', () => {
    const hold = new MenuHold<ReturnType<typeof menu>>();
    hold.shown(menu(3));
    hold.begin(0);
    hold.begin(300);
    expect(hold.standIn(MENU_HOLD_MS + 1, 800, 600)).toBeNull();
  });
});
