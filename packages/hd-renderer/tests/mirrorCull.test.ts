import { describe, expect, it } from 'vitest';
import { Box3, Group, OrthographicCamera, Scene, Vector3 } from 'three/webgpu';
import { MIRROR_CULL_MARGIN, mirrorInView, trackMirrorCullable, withMirrorCull } from '../src/mirrorCull';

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
});
