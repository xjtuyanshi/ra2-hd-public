import { describe, expect, it } from 'vitest';
import { LiveView } from '../src/live/liveView';

const shown = (x: number, y: number, z = 416, visible = true) => ({
  root: { visible },
  motion: { hasShown: true, shown: { x, y, z } },
});
function view(visuals: Map<number, unknown>, cameraPixel: { x: number; y: number } | null) {
  return Object.assign(Object.create(LiveView.prototype), { visuals, cameraPixel }) as LiveView;
}

describe('LiveView.presentedShifts', () => {
  it('measures each shown object as presented now against its engine position in another state', () => {
    // The HD view presents the tank further on, on a camera that has scrolled on.
    const live = view(new Map([[1, shown(2944, 2560)]]), { x: 140, y: 50 });
    const [s] = live.presentedShifts({ view: { x: 115, y: 50 }, objects: new Map([[1, { x: 2688, y: 2560, z: 416 }]]) })!;
    expect(s!.uid).toBe(1);
    // Engine pixel in the depicted view: x = (2688 - 2560) * 30 / 256 - 115.
    expect(s!.x).toBeCloseTo(15 - 115);
    expect(s!.y).toBeCloseTo(((2688 + 2560) * 15) / 256 - 60 - 50);
    // Presented: x = (2944 - 2560) * 30 / 256 - 140 = -95, so the marks move 5 px right and 7.5 px down.
    expect(s!.dx).toBeCloseTo(-95 - (15 - 115));
    expect(s!.dy).toBeCloseTo(((2944 + 2688 - 2 * 2688) * 15) / 256);
  });

  it('leaves out objects hidden now, never presented or absent from the depicted state', () => {
    const live = view(
      new Map<number, unknown>([
        [1, shown(0, 0, 0, false)],
        [2, { root: { visible: true }, motion: { hasShown: false, shown: { x: 0, y: 0, z: 0 } } }],
        [3, shown(0, 0)],
      ]),
      { x: 0, y: 0 },
    );
    const objects = new Map([
      [1, { x: 0, y: 0, z: 0 }],
      [2, { x: 0, y: 0, z: 0 }],
      [4, { x: 0, y: 0, z: 0 }],
    ]);
    expect(live.presentedShifts({ view: { x: 0, y: 0 }, objects })).toEqual([]);
    expect(view(new Map(), null).presentedShifts({ view: { x: 0, y: 0 }, objects })).toBeNull();
  });
});
