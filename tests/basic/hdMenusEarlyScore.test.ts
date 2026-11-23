import { afterEach, describe, expect, it, vi } from 'vitest';
import { startHdMenus } from '../../src/ui/pages/game/hdMenus';
import type { MenuHint, MenuSnapshot } from '../../src/vm86/menuSnapshot';

const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const STALE_DIALOG = 262244;
const SCORE_DIALOG = 327780;
const SCORE_IDS = [1745, 1685, 1684, 1935, 1936, 1937];
const staleSnapshot = (dialogHwnd = STALE_DIALOG): MenuSnapshot => ({
  generation: 38,
  width: 800,
  height: 600,
  dialogHwnd,
  complete: true,
  moviePlaying: false,
  pointer: { x: 0, y: 0 },
  // Root only: a dialog the HD layer does not know, so the normal path never draws it.
  controls: [
    {
      hwnd: dialogHwnd,
      parent: 0,
      id: 0,
      className: '#32770',
      style: 0x50000000,
      text: '',
      textComplete: true,
      rect: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      enabled: true,
      focused: false,
      pressed: false,
    },
  ],
});

async function harness(battle = true) {
  const button = { normal: 'plate.png', hover: 'plate.png', pressed: 'plate.png', disabled: 'plate.png' };
  const side = { plain: 'sc-plain.png', bars: 'sc-bars.png', plain1x: 'sc-plain-1x.png', bars1x: 'sc-bars-1x.png' };
  vi.stubGlobal('fetch', async (url: string) => ({
    ok: true,
    json: async () =>
      url.endsWith('menus.json')
        ? {
            version: 1,
            strings: 'strings.json',
            main: { shell: 'shell.png', buttons: button },
            themes: { 0: { background: 'dialog.png', buttons: button } },
            score: { scale: 2, size: [800, 600], row: [20, 100, 440, 36], sides: { 0: side } },
          }
        : {},
    blob: async () => Object.assign(new Blob(), { file: url }),
  }));
  const bitmaps: { file: string; width: number; height: number }[] = [];
  vi.stubGlobal('createImageBitmap', async (blob: Blob & { file: string }) => {
    const device = blob.file.includes('sc-') && !blob.file.includes('-1x');
    const bitmap = { file: blob.file, width: device ? 1600 : 800, height: device ? 1200 : 600, close: vi.fn() };
    bitmaps.push(bitmap);
    return bitmap;
  });
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          drawImage() {},
          getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        };
      }
    },
  );
  const drawn: { file: string; args: number[] }[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(target, name: string) {
      if (name in target) return target[name];
      return (...args: unknown[]) => {
        if (name === 'drawImage')
          drawn.push({ file: (args[0] as { file: string }).file, args: args.slice(1) as number[] });
      };
    },
    set(target, name: string, value) {
      target[name] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  const canvas = {
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    width: 0,
    height: 0,
    setAttribute: vi.fn(),
    getContext: () => ctx,
    remove: vi.fn(),
  };
  vi.stubGlobal('document', { createElement: () => canvas, pointerLockElement: null });
  const frames: FrameRequestCallback[] = [];
  const polls: (() => void)[] = [];
  const timeouts: (() => void)[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('setTimeout', (callback: () => void) => timeouts.push(callback));
  vi.stubGlobal('clearTimeout', vi.fn());
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      devicePixelRatio: 2,
      setTimeout: (callback: () => void) => polls.push(callback),
    }),
  );
  const screen = Object.assign(new EventTarget(), {
    offsetLeft: 0,
    offsetTop: 0,
    clientWidth: 1600,
    clientHeight: 1200,
    parentElement: { appendChild: vi.fn() },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1600, height: 1200 }),
  });
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  const clock = { now: 1000 };
  const control = {
    battle,
    snapshot: staleSnapshot() as MenuSnapshot | null,
    hint: null as MenuHint | null,
    pictureGeneration: 37,
  };
  const getMenuSnapshot = vi.fn(async () => control.snapshot);
  const getMenuHint = vi.fn(async () => control.hint);
  const menus = await startHdMenus({
    screen: screen as unknown as HTMLCanvasElement,
    vm: { getMenuSnapshot, getMenuHint } as unknown as Parameters<typeof startHdMenus>[0]['vm'],
    side: () => 0,
    pageCursorAvailable: () => true,
    battleActive: () => control.battle,
    matchEnding: () => control.battle,
    frameSize: () => ({ width: 800, height: 600 }),
    pictureGeneration: () => control.pictureGeneration,
  });
  const paint = () => {
    while (frames.length) frames.shift()!(0);
  };
  const poll = async () => {
    polls.shift()!();
    await settle();
    paint();
  };
  await settle();
  paint();
  return { canvas, control, drawn, poll, paint, timeouts, clock, getMenuHint, menus: menus! };
}

describe('early score backdrop in the HD menu layer', () => {
  it('draws the score backdrop from the hint while the snapshot is still the previous dialog, then falls back', async () => {
    const h = await harness();
    // Battle running: the art of the player's side is prefetched, the layer is inactive.
    expect(h.canvas.style.display).toBe('none');
    await h.poll();
    h.control.battle = false;
    // Battle over: native picture and snapshot are the previous dialog's (generation mismatch): original picture.
    await h.poll();
    expect(h.canvas.style.display).toBe('none');
    expect(h.canvas.dataset.fallback).toBe('picture-generation');
    // The host's live dialog state says the score dialog is up: backdrop at once, no texts or rows.
    h.control.hint = { dialogHwnd: SCORE_DIALOG, controlIds: SCORE_IDS };
    h.drawn.length = 0;
    await h.poll();
    expect(h.canvas.style.display).toBe('block');
    expect(h.canvas.dataset.early).toBe('1');
    expect(h.canvas.dataset.screen).toBe('score');
    expect(h.canvas.dataset.generation).toBeUndefined();
    expect(h.drawn.map((d) => d.file.split('/').pop())).toEqual(['sc-plain.png', 'shell.png']);
    expect(h.drawn[0]!.args).toEqual([0, 0, 800, 600]);
    // It is some other dialog after all: gone with the next frame.
    h.control.hint = { dialogHwnd: SCORE_DIALOG, controlIds: [1684, 1672, 1673] };
    await h.poll();
    expect(h.canvas.style.display).toBe('none');
    expect(h.canvas.dataset.early).toBeUndefined();
    // A hint is no rejection: a later score hint for the window arms it again (ids of one dialog only grow).
    h.control.hint = { dialogHwnd: SCORE_DIALOG, controlIds: SCORE_IDS };
    await h.poll();
    expect(h.canvas.style.display).toBe('block');
    h.control.hint = null;
    await h.poll();
    expect(h.canvas.style.display).toBe('none');
  });

  it('rejects the dialog when its own complete snapshot arrives and is not the score dialog', async () => {
    const h = await harness();
    await h.poll();
    h.control.battle = false;
    h.control.hint = { dialogHwnd: SCORE_DIALOG, controlIds: SCORE_IDS };
    await h.poll();
    await h.poll();
    expect(h.canvas.dataset.early).toBe('1');
    // The late snapshot belongs to the pending window but its controls are not a known dialog (root only).
    h.control.snapshot = { ...staleSnapshot(SCORE_DIALOG), generation: 39 };
    await h.poll();
    expect(h.canvas.style.display).toBe('none');
    expect(h.canvas.dataset.early).toBeUndefined();
    // Still rejected on the next hint of the same window.
    await h.poll();
    expect(h.canvas.style.display).toBe('none');
  });

  it('expires without fresh hints, and a new battle forgets the rejection (window handles are reused)', async () => {
    const h = await harness();
    await h.poll();
    h.control.battle = false;
    h.control.hint = { dialogHwnd: SCORE_DIALOG, controlIds: SCORE_IDS };
    await h.poll();
    await h.poll();
    expect(h.canvas.dataset.early).toBe('1');
    // No further hint arrives (the request stalls): after the TTL the layer shows the original picture again.
    h.control.hint = null;
    h.clock.now += 600;
    h.paint();
    await h.poll();
    expect(h.canvas.style.display).toBe('none');
    // Next match, same window handle for its score dialog: early again.
    h.control.battle = true;
    await h.poll();
    h.control.battle = false;
    h.control.hint = { dialogHwnd: SCORE_DIALOG, controlIds: SCORE_IDS };
    await h.poll();
    await h.poll();
    expect(h.canvas.dataset.early).toBe('1');
    expect(h.canvas.style.display).toBe('block');
  });

  it('asks for hints only after a battle was seen, never in ordinary menus', async () => {
    const menusOnly = await harness(false);
    await menusOnly.poll();
    await menusOnly.poll();
    expect(menusOnly.getMenuHint).not.toHaveBeenCalled();
    menusOnly.menus.dispose();
    const afterBattle = await harness(true);
    afterBattle.control.battle = false;
    await afterBattle.poll();
    expect(afterBattle.getMenuHint).toHaveBeenCalled();
    afterBattle.menus.dispose();
  });
});
