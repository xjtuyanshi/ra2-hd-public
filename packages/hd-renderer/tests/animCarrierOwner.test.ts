import { describe, expect, it } from 'vitest';
import { visibleObjectEffects } from '../src/live/liveView';
import type { LiveSnapshot } from '../src/live/liveView';

const para = (owner?: number) => ({
  id: 1,
  uid: 2,
  type: 'PARACH',
  x: 0,
  y: 0,
  z: 2000,
  frameCount: 70,
  buildingAnim: false,
  invisible: false,
  ...(owner !== undefined ? { owner } : {}),
  attachedTo: { id: 10, uid: 20, kind: 'infantry' },
});

function snapshot(anim: ReturnType<typeof para>, hidden = false): LiveSnapshot {
  return {
    frame: 1,
    view: { x: 0, y: 0 },
    houses: [{ index: 3, colorIndex: 25 }],
    localHouse: 3,
    objects: [
      {
        id: 10,
        uid: 20,
        kind: 'infantry',
        type: 'E1',
        owner: 3,
        x: 0,
        y: 0,
        z: 2000,
        facingRaw: 0,
        health: 1,
        isSelected: false,
        ...(hidden ? { nativeHidden: true } : {}),
      },
    ],
    effects: { anims: [anim], bullets: [], particleSystems: [] },
  } as unknown as LiveSnapshot;
}

describe('ownerless attached anims', () => {
  it("take their carrier's house (paratrooper canopy in the player's colours)", () => {
    expect(visibleObjectEffects(snapshot(para()))!.anims[0]!.owner).toBe(3);
    expect(visibleObjectEffects(snapshot(para(-1)))!.anims[0]!.owner).toBe(3);
  });
  it('keep an owner the engine reported and are dropped with a hidden carrier', () => {
    expect(visibleObjectEffects(snapshot(para(1)))!.anims[0]!.owner).toBe(1);
    expect(visibleObjectEffects(snapshot(para(), true))!.anims).toEqual([]);
  });
});
