import { afterEach, describe, expect, it, vi } from 'vitest';
import { MENU_INPUT_QUIET_MS, MENU_LOAD_QUIET_MS, MenuInputClock } from '../../src/ui/pages/game/hdMenuWarm';

class Target {
  listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, listener: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
  count() {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

describe('menu-time HD preparation yields to input', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is quiet before any input', () => {
    const target = new Target();
    const clock = new MenuInputClock(target as never);
    expect(clock.busy(0)).toBe(false);
    expect(clock.pressedWithin(0)).toBe(false);
  });

  it('a move pauses frames, not view construction; a click pauses both', () => {
    const target = new Target();
    const clock = new MenuInputClock(target as never);
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    target.fire('pointermove');
    expect(clock.busy(1000 + MENU_INPUT_QUIET_MS - 1)).toBe(true);
    expect(clock.busy(1000 + MENU_INPUT_QUIET_MS)).toBe(false);
    expect(clock.pressedWithin(1001)).toBe(false);
    now.mockReturnValue(2000);
    target.fire('pointerdown');
    expect(clock.busy(2100)).toBe(true);
    expect(clock.pressedWithin(2000 + MENU_LOAD_QUIET_MS - 1)).toBe(true);
    expect(clock.pressedWithin(2000 + MENU_LOAD_QUIET_MS)).toBe(false);
    now.mockReturnValue(5000);
    target.fire('keydown');
    expect(clock.pressedWithin(5001)).toBe(true);
  });

  it('removes every listener on dispose', () => {
    const target = new Target();
    const clock = new MenuInputClock(target as never);
    expect(target.count()).toBe(5);
    clock.dispose();
    expect(target.count()).toBe(0);
  });
});
