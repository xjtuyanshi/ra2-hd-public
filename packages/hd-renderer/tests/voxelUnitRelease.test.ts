import { describe, expect, it } from 'vitest';
import type { Material, Mesh, Object3D } from 'three/webgpu';
import type { VoxelModel } from '../../ra2-assets/src/manifest';
import { AtmosphereNodes } from '../src/atmosphere';
import type { HdRenderer } from '../src/HdRenderer';
import { VoxelUnits } from '../src/live/voxelUnits';
import type { Ra2Cache } from '../src/ra2/cache';
import type { HdWorld } from '../src/ra2/world';
import { syntheticSection } from './fixtures/syntheticVoxels';

const model: VoxelModel = {
  id: 'MTNK',
  palette: 'unit',
  normalsMode: 4,
  turretOffset: 50,
  parts: (['body', 'turret'] as const).map((role) => ({ role, sections: [syntheticSection(2, true)] })),
};

/**
 * three's WebGPU RenderObject listens for 'dispose' on its object, material and geometry and is freed only by one of
 * them (three 0.186 RenderObject/RenderObjects). This stands in for those listeners: a removed unit must release every
 * object it drew, including its shadow, water and contact twins, while the shared, cached geometry and materials of
 * its type are kept for the next unit.
 */
describe('removing a voxel unit releases its renderer objects', () => {
  it('sends dispose to every object of the unit and to none of the shared resources', () => {
    const nodes = new AtmosphereNodes();
    const hd = {
      nodes,
      settings: { voxelLook: 'engine' },
      terrainDepth: { setCaptured() {} },
    } as unknown as HdRenderer;
    const world = { nodes } as HdWorld;
    const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as unknown as Ra2Cache;
    const units = new VoxelUnits(hd, world, cache);
    const unit = units.build(model, 'unit', 'MTNK@unit');
    const objects: Object3D[] = [];
    unit.root.traverse((object) => objects.push(object));
    const released = new Set<Object3D>();
    for (const object of objects) object.addEventListener('dispose' as never, () => released.add(object));
    const shared = new Set<Material>();
    let sharedDisposed = 0;
    for (const object of objects) {
      const mesh = object as Mesh;
      if (!mesh.isMesh) continue;
      for (const material of [mesh.material].flat()) shared.add(material);
      mesh.geometry.addEventListener('dispose', () => sharedDisposed++);
    }
    for (const material of shared) material.addEventListener('dispose', () => sharedDisposed++);
    expect(objects.filter((o) => o.name.startsWith('voxel-')).length).toBeGreaterThan(0);

    units.dispose(unit);

    expect(unit.root.parent).toBeNull();
    expect([...released].length).toBe(objects.length);
    expect(sharedDisposed).toBe(0);
    // The next unit of the type still draws from the cached geometry.
    const next = units.build(model, 'unit', 'MTNK@unit');
    const geometries = (root: Object3D) => {
      const out: unknown[] = [];
      root.traverse((o) => (o as Mesh).isMesh && out.push((o as Mesh).geometry));
      return out;
    };
    expect(geometries(next.root).some((g) => geometries(unit.root).includes(g))).toBe(true);
    nodes.dispose();
  });

  it('forgets a unit when it is disposed through a copy, as LiveView passes its Visual', () => {
    const nodes = new AtmosphereNodes();
    const hd = {
      nodes,
      settings: { voxelLook: 'remaster' },
      terrainDepth: { setCaptured() {} },
    } as unknown as HdRenderer;
    const world = { nodes } as HdWorld;
    const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as unknown as Ra2Cache;
    const units = new VoxelUnits(hd, world, cache);
    const internals = units as unknown as {
      smoothSets: Map<unknown, Map<unknown, { units: Set<{ root: Object3D }> }>>;
      pending: Map<unknown, Set<{ root: Object3D }>>;
    };
    const registered = (root: Object3D) => {
      let n = 0;
      for (const sets of internals.smoothSets.values())
        for (const record of sets.values()) for (const entry of record.units) if (entry.root === root) n++;
      for (const waiting of internals.pending.values()) for (const entry of waiting) if (entry.root === root) n++;
      return n;
    };
    const built = Array.from({ length: 5 }, () => units.build(model, 'unit', 'MTNK@unit'));
    expect(built.every((unit) => registered(unit.root) > 0)).toBe(true);
    for (const unit of built) units.dispose({ ...unit, mode: 'voxel' } as typeof unit);
    expect(built.map((unit) => registered(unit.root))).toEqual([0, 0, 0, 0, 0]);
    nodes.dispose();
  });
});
