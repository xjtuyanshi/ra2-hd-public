import { describe, expect, it } from 'vitest';
import { Box3, BoxGeometry, Group, MeshStandardNodeMaterial, OrthographicCamera, Scene, Vector3 } from 'three/webgpu';
import { instantiateVoxel } from '../src/ra2/voxels';
import {
  MIRROR_CULL_MARGIN,
  MirrorWaterCells,
  mirrorInView,
  setMirrorCullBounds,
  trackMirrorCullable,
  withMirrorCull,
} from '../src/mirrorCull';

/** A top-down camera over a 40 x 40 cell field: NDC x = (x - 20) / 20, NDC y = (20 - z) / 20. */
function camera(): OrthographicCamera {
  const c = new OrthographicCamera(-20, 20, 20, -20, 0.1, 400);
  c.position.set(20, 100, 20);
  c.up.set(0, 0, -1);
  c.lookAt(20, 0, 20);
  c.updateMatrixWorld();
  return c;
}

describe('mirror culling', () => {
  it('skips a mirror whose water is out of view', () => {
    expect(mirrorInView(camera(), new Box3(new Vector3(2, 0, 2), new Vector3(6, 0, 6)))).toBe(true);
    expect(mirrorInView(camera(), new Box3(new Vector3(60, 0, 60), new Vector3(70, 0, 70)))).toBe(false);
  });

  it('hides only units whose mirrored box misses the water box with its margin, during the render alone', () => {
    const scene = new Scene();
    const unit = (x: number, z: number) => {
      const g = new Group();
      trackMirrorCullable(g);
      g.position.set(x, 1, z);
      scene.add(g);
      return g;
    };
    const water = new Box3(new Vector3(2, 0, 2), new Vector3(8, 0, 8));
    const near = unit(10, 5); // its box reaches the water
    const far = unit(36, 36);
    const edge = unit(8 + 6 + MIRROR_CULL_MARGIN * 20 - 0.5, 5); // inside the margin
    const offView = unit(30, 30);
    offView.visible = false;
    scene.updateMatrixWorld();
    const seen = withMirrorCull(camera(), 0, water, () => [near.visible, far.visible, edge.visible, offView.visible]);
    expect(seen).toEqual([true, false, true, false]);
    expect([near.visible, far.visible, edge.visible, offView.visible]).toEqual([true, true, true, false]);
    // Removed from the scene: no longer considered.
    scene.remove(far);
    expect(withMirrorCull(camera(), 0, water, () => far.visible)).toBe(true);
  });

  it('with water cells, keeps only units whose reflections can reach a cell, inside a box that spans the map', () => {
    const scene = new Scene();
    const unit = (x: number, z: number) => {
      const g = new Group();
      trackMirrorCullable(g);
      g.position.set(x, 1, z);
      scene.add(g);
      return g;
    };
    // Two lakes at opposite corners: their union box covers the whole field.
    const cells = new MirrorWaterCells(new Float32Array([0, 0, 3, 3, 0, 37, 37, 40, 40, 0]));
    const box = new Box3(new Vector3(0, 0, 0), new Vector3(40, 0, 40));
    const nearA = unit(5, 2);
    const nearB = unit(35, 38);
    const middle = unit(20, 20);
    scene.updateMatrixWorld();
    const seen = withMirrorCull(camera(), 0, box, () => [nearA.visible, nearB.visible, middle.visible], cells);
    expect(seen).toEqual([true, true, false]);
    expect(middle.visible).toBe(true);
    scene.clear();
  });
});

describe('mirror culling by object bounds', () => {
  const water = new Box3(new Vector3(2, 0, 2), new Vector3(8, 0, 8));
  const placed = (x: number, radius?: () => number) => {
    const scene = new Scene();
    const g = new Group();
    trackMirrorCullable(g, radius);
    g.position.set(x, 1, 5);
    scene.add(g);
    scene.updateMatrixWorld();
    return g;
  };

  it('uses an object’s own radius, keeping every object whose bounds still reach the water', () => {
    setMirrorCullBounds(true);
    // 4 cells beyond the water's margin: inside the fixed 6-cell box, outside a 1-cell bound.
    const x = 8 + MIRROR_CULL_MARGIN * 20 + 4;
    const small = placed(x, () => 1);
    expect(withMirrorCull(camera(), 0, water, () => small.visible)).toBe(false);
    const reaching = placed(8 + MIRROR_CULL_MARGIN * 20 + 0.5, () => 1);
    expect(withMirrorCull(camera(), 0, water, () => reaching.visible)).toBe(true);
    const unknown = placed(x);
    expect(withMirrorCull(camera(), 0, water, () => unknown.visible)).toBe(true);
    const broken = placed(x, () => NaN);
    expect(withMirrorCull(camera(), 0, water, () => broken.visible)).toBe(true);
  });

  it('bounds a voxel unit by its parts at its world scale', () => {
    setMirrorCullBounds(true);
    const scene = new Scene();
    const at = (x: number, scale: number) => {
      const { root } = instantiateVoxel(
        [{ role: 'body', geometry: new BoxGeometry(), turretOffset: 0 }],
        new MeshStandardNodeMaterial(),
      );
      root.position.set(x, 1, 5);
      root.scale.setScalar(scale);
      scene.add(root);
      return root;
    };
    // A unit cube: capture radius sqrt(3)/2; 3 cells beyond the margin is out of a 1x bound, inside a 4x one.
    const far = at(8 + MIRROR_CULL_MARGIN * 20 + 3, 1);
    const big = at(8 + MIRROR_CULL_MARGIN * 20 + 3, 4);
    scene.updateMatrixWorld();
    expect(withMirrorCull(camera(), 0, water, () => [far.visible, big.visible])).toEqual([false, true]);
  });

  it('falls back to the fixed box with the kill switch', () => {
    setMirrorCullBounds(false);
    try {
      const small = placed(8 + MIRROR_CULL_MARGIN * 20 + 4, () => 1);
      expect(withMirrorCull(camera(), 0, water, () => small.visible)).toBe(true);
    } finally {
      setMirrorCullBounds(true);
    }
  });
});
