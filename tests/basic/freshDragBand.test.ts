import { describe, expect, it } from 'vitest';
import type { GameCommandOverlay } from '../../src/games/renderState';
import { FreshDragBand } from '../../src/ui/pages/game/freshDragBand';

function overlay(x = 100, y = 100, width = 1, height = 1): GameCommandOverlay {
  return {
    stamp: 1,
    overflow: false,
    rectangles: [{ rect: { x, y, width, height }, clip: { x: 0, y: 0, width: 800, height: 600 }, colour: 65535 }],
    placementCells: [],
    strokes: [],
  };
}

describe('fresh confirmed drag-band presentation', () => {
  it('waits for native confirmation and preserves the exact settled native rectangle without mutating it', () => {
    const drag = new FreshDragBand();
    const original = overlay(100, 100, 21, 31);
    expect(drag.present(original)).toBe(original);
    drag.begin({ x: 100, y: 100 });
    drag.move({ x: 120.9, y: 130.4 });
    const empty = { ...original, rectangles: [] };
    expect(drag.present(empty)).toBe(empty);
    const copy = structuredClone(original);
    expect(drag.present(original)).toEqual(original);
    drag.move({ x: 80, y: 70 });
    const projected = drag.present(original);
    expect(projected.rectangles[0]!.rect).toEqual({ x: 80, y: 70, width: 21, height: 31 });
    expect(projected.rectangles[0]!.clip).toBe(original.rectangles[0]!.clip);
    expect(projected.rectangles[0]!.colour).toBe(65535);
    expect(original).toEqual(copy);
  });

  it('clears immediately on release, rejects an old origin, and does not resurrect a delayed journal', () => {
    const drag = new FreshDragBand();
    drag.begin({ x: 100, y: 100 });
    drag.move({ x: 150, y: 150 });
    expect(drag.present(overlay()).rectangles[0]!.rect.width).toBe(51);
    drag.end();
    expect(drag.present(overlay()).rectangles).toEqual([]);
    expect(drag.present(overlay(100, 100, 51, 51)).rectangles).toEqual([]);
    drag.begin({ x: 200, y: 200 });
    expect(drag.present(overlay()).rectangles).toEqual([]);
    expect(drag.present(overlay(200, 200)).rectangles[0]!.rect).toEqual({
      x: 200,
      y: 200,
      width: 1,
      height: 1,
    });
  });

  it('retains overflow and unknown multi-rectangle journals instead of inventing a drag', () => {
    const drag = new FreshDragBand();
    drag.begin({ x: 100, y: 100 });
    drag.move({ x: 150, y: 150 });
    const overflow = { ...overlay(), overflow: true };
    expect(drag.present(overflow)).toBe(overflow);
    const multiple = overlay();
    multiple.rectangles.push(overlay(200, 200).rectangles[0]!);
    expect(drag.present(multiple)).toBe(multiple);
  });

  it('defers to a changed native origin during a confirmed gesture, including edge scrolling', () => {
    const drag = new FreshDragBand();
    drag.begin({ x: 100, y: 100 });
    drag.move({ x: 150, y: 150 });
    expect(drag.present(overlay()).rectangles[0]!.rect.width).toBe(51);
    const shifted = overlay(80, 80, 51, 51);
    expect(drag.present(shifted)).toBe(shifted);
    expect(drag.present(shifted)).toBe(shifted);
    expect(drag.present(overlay()).rectangles[0]!.rect.width).toBe(51);
  });
});
