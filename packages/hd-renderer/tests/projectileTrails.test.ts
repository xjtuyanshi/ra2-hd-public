import { describe, expect, it } from 'vitest';
import { NormalBlending, Vector3, type MeshBasicNodeMaterial } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { ProjectileTrails } from '../src/live/projectileTrails';
import type { LiveEffects } from '../src/live/effects';
import type { DirtyAttribute } from '../src/dirtyAttribute';
import { engineAnchor } from '../src/live/effectSprites';

describe('painted native projectile trails', () => {
  it('uses native points and opacity, preserves shroud changes and removes detached tails without host clocks', () => {
    const layer = new ProjectileTrails(uniform(new Vector3(1, 0, 0)), uniform(new Vector3(0, 1, 0)), uniform(1));
    const fx: LiveEffects = {
      anims: [],
      bullets: [],
      particleSystems: [],
      lineTrails: [
        {
          id: 1,
          ownerId: 0,
          color: [216, 216, 255],
          segments: [{ source: { x: 256, y: 512, z: 104 }, target: { x: 128, y: 512, z: 104 }, intensity: 127 }],
        },
      ],
    };
    layer.update(fx, () => false);
    expect(layer.mesh.count).toBe(1);
    const buffers = (layer as unknown as { strokes: { from: DirtyAttribute; color: DirtyAttribute } }).strokes;
    expect(Array.from(buffers.from.array.slice(0, 3))).toEqual(engineAnchor(256, 512, 104).toArray().map(Math.fround));
    expect(buffers.color.array[3]).toBeCloseTo(127 / 255);
    expect((layer.mesh.material as MeshBasicNodeMaterial).blending).toBe(NormalBlending);
    layer.update(fx, () => true);
    expect(layer.mesh.count).toBe(0);
    layer.update(fx, () => false);
    expect(layer.mesh.count).toBe(1);
    layer.update({ ...fx, lineTrails: [] }, () => false);
    expect(layer.mesh.visible).toBe(false);
    layer.dispose();
  });
});
