import { afterEach, describe, expect, it, vi } from 'vitest';
import { startHdCommandOverlay } from '../../src/ui/pages/game/hdCommandOverlay';
import * as assetsModule from '../../packages/hd-renderer/src/ui/uiAssets';
import type { GameCommandOverlay } from '../../src/games/renderState';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(freshDragBand: boolean) {
  const ctx = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
  };
  const remove = vi.fn();
  const win = Object.assign(new EventTarget(), { devicePixelRatio: 1 });
  const doc = Object.assign(new EventTarget(), {
    createElement: () => ({ style: {}, getContext: () => ctx, remove, width: 800, height: 600 }),
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const dispose = vi.fn();
  vi.spyOn(assetsModule, 'createUiAssets').mockReturnValue({
    cursor: () => null,
    dispose,
  } as unknown as ReturnType<typeof assetsModule.createUiAssets>);
  const screen = Object.assign(new EventTarget(), {
    parentElement: { insertBefore: vi.fn() },
    offsetParent: null,
    offsetLeft: 0,
    offsetTop: 0,
    clientWidth: 800,
    clientHeight: 600,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  });
  const layer = startHdCommandOverlay(
    { screen: screen as unknown as HTMLCanvasElement, frameSize: () => ({ width: 800, height: 600 }) },
    { freshDragBand },
  );
  const native: GameCommandOverlay = {
    stamp: 1,
    overflow: false,
    rectangles: [
      { rect: { x: 100, y: 100, width: 1, height: 1 }, clip: { x: 0, y: 0, width: 800, height: 600 }, colour: 65535 },
    ],
    placementCells: [],
    strokes: [],
  };
  const pointer = (target: EventTarget, type: string, x: number, y: number, buttons = 1) =>
    target.dispatchEvent(
      Object.assign(new Event(type), {
        pointerType: 'mouse',
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
      }),
    );
  return { layer, native, ctx, screen, doc, win, pointer, remove, dispose };
}

describe('fresh drag-band controller ownership', () => {
  it('draws a confirmed endpoint in the input event, clears an outside release, and removes every listener', () => {
    const f = fixture(true);
    const screenRemove = vi.spyOn(f.screen, 'removeEventListener');
    const documentRemove = vi.spyOn(f.doc, 'removeEventListener');
    const windowRemove = vi.spyOn(f.win, 'removeEventListener');
    f.pointer(f.screen, 'pointerdown', 100, 100);
    f.layer.update(f.native);
    f.ctx.fillRect.mockClear();
    f.pointer(f.screen, 'pointermove', 150, 160);
    expect(f.ctx.fillRect).toHaveBeenCalledWith(100, 100, 51, 1);
    expect(f.native.rectangles[0]!.rect.width).toBe(1);
    f.ctx.fillRect.mockClear();
    f.pointer(f.doc, 'pointerup', 900, 900, 0);
    f.layer.update(f.native);
    expect(f.ctx.fillRect).not.toHaveBeenCalled();
    f.layer.dispose();
    expect(screenRemove).toHaveBeenCalledTimes(2);
    expect(documentRemove).toHaveBeenCalledTimes(2);
    expect(windowRemove).toHaveBeenCalledTimes(1);
    expect(f.dispose).toHaveBeenCalledOnce();
    expect(f.remove).toHaveBeenCalledOnce();
    f.ctx.clearRect.mockClear();
    f.pointer(f.screen, 'pointermove', 190, 190);
    expect(f.ctx.clearRect).not.toHaveBeenCalled();
  });

  it('keeps rollback inert and cancels a confirmed visual drag on blur', () => {
    const f = fixture(false);
    f.pointer(f.screen, 'pointerdown', 100, 100);
    f.layer.update(f.native);
    f.ctx.clearRect.mockClear();
    f.pointer(f.screen, 'pointermove', 150, 160);
    expect(f.ctx.clearRect).not.toHaveBeenCalled();
    f.layer.setFreshDragBand(true);
    f.pointer(f.screen, 'pointerdown', 100, 100);
    f.layer.update(f.native);
    f.pointer(f.screen, 'pointermove', 150, 160);
    f.ctx.fillRect.mockClear();
    f.win.dispatchEvent(new Event('blur'));
    expect(f.ctx.fillRect).not.toHaveBeenCalled();
    f.layer.dispose();
  });
});
