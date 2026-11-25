import { describe, expect, it } from 'vitest';
import { BoxGeometry, MeshStandardNodeMaterial, type Mesh } from 'three/webgpu';
import { float, vec4 } from 'three/tsl';
import { instantiateVoxel, setVoxelVariantGraphSharing } from '../src/ra2/voxels';

describe('translucent voxel variant', () => {
  it('keeps the nodes its source material carries in userData (three drops them on clone)', () => {
    // Without the silhouette node the variant's shader did not build and the unit was drawn solid black: a tank being
    // erased by a Chrono Legionnaire, a cloaked submarine seen by its owner.
    const source = new MeshStandardNodeMaterial();
    const silhouette = { marker: 'silhouette node' };
    source.userData.silhouetteNode = silhouette;
    const unit = instantiateVoxel([{ role: 'body', geometry: new BoxGeometry(), turretOffset: 0 }], source);
    unit.root.setOpacity(0.5);
    const variant = unit.root.partMeshes[0]!.material as MeshStandardNodeMaterial;
    expect(variant).not.toBe(source);
    expect(variant.transparent).toBe(true);
    expect(variant.userData.silhouetteNode).toBe(silhouette);
    // Opaque again: the shared source material itself.
    unit.root.setOpacity(1);
    expect(unit.root.partMeshes[0]!.material).toBe(source);
    unit.root.disposeOpacityMaterials();
  });
});

describe('shared opacity-variant graphs', () => {
  const twinOf = (unit: ReturnType<typeof instantiateVoxel>) =>
    unit.root.partMeshes[0]!.children.find((c) => c.name === 'voxel-depth-prepass') as Mesh;
  const pair = () => {
    const source = new MeshStandardNodeMaterial();
    source.outputNode = vec4(0.25, 0.5, 0.75, 1);
    source.depthNode = float(0.5);
    const make = () => instantiateVoxel([{ role: 'body', geometry: new BoxGeometry(), turretOffset: 0 }], source);
    return [make(), make()] as const;
  };

  it('gives units of one source the same derived output and depth graphs, with their own opacity', () => {
    // A graph built anew per unit had new node ids, so three's shader cache key differed and every unit's first
    // translucent frame built its shaders again on the page's thread (perfopt2 2026-11-24).
    setVoxelVariantGraphSharing(true);
    const [a, b] = pair();
    a.root.setOpacity(0.5);
    b.root.setOpacity(0.25);
    const va = a.root.partMeshes[0]!.material as MeshStandardNodeMaterial;
    const vb = b.root.partMeshes[0]!.material as MeshStandardNodeMaterial;
    expect(va).not.toBe(vb);
    expect(va.opacity).toBe(0.5);
    expect(vb.opacity).toBe(0.25);
    expect(va.outputNode).toBe(vb.outputNode);
    expect(va.customProgramCacheKey()).toBe(vb.customProgramCacheKey());
    const da = twinOf(a).material as MeshStandardNodeMaterial;
    const db = twinOf(b).material as MeshStandardNodeMaterial;
    expect(da).not.toBe(db);
    expect(da.depthNode).toBe(db.depthNode);
    expect(da.customProgramCacheKey()).toBe(db.customProgramCacheKey());
    a.root.disposeOpacityMaterials();
    b.root.disposeOpacityMaterials();
  });

  it('builds one graph per unit with the kill switch (the previous behaviour)', () => {
    setVoxelVariantGraphSharing(false);
    try {
      const [a, b] = pair();
      a.root.setOpacity(0.5);
      b.root.setOpacity(0.5);
      const va = a.root.partMeshes[0]!.material as MeshStandardNodeMaterial;
      const vb = b.root.partMeshes[0]!.material as MeshStandardNodeMaterial;
      expect(va.outputNode).not.toBe(vb.outputNode);
      expect((twinOf(a).material as MeshStandardNodeMaterial).depthNode).not.toBe(
        (twinOf(b).material as MeshStandardNodeMaterial).depthNode,
      );
    } finally {
      setVoxelVariantGraphSharing(true);
    }
  });
});
