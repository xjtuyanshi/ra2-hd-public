import { Box3, Frustum, Matrix4, Vector3, type Camera, type Object3D } from 'three/webgpu';

/**
 * Leaving out of a planar mirror's render what no visible mirror texel can show (generic: any horizontal mirror).
 *
 * A water mirror renders the whole scene again from the mirrored camera, every frame the mirroring surface is drawn.
 * In a 600-unit battle that nested render was 18 % of the page's main thread (perf8 profile, 2026-11-22), most of it
 * the vehicles, whose reflections mostly fall where no water is. A mirror texel is only read by a water fragment at
 * about the same screen position (the reflection of P is drawn where the main camera sees P mirrored in the plane, and
 * water reads it there, displaced by its ripples), so:
 * - with the water's box outside the camera's view, the mirror is not rendered at all;
 * - an object registered with `trackMirrorCullable` is left out when the screen box of its mirrored bounds, widened by
 *   `MIRROR_CULL_MARGIN`, misses the screen box of the water.
 * Both only drop texels no fragment samples, so the picture does not change.
 */

/** Screen margin in NDC units (a screen is 2 wide) around the water's box: well above the largest ripple displacement
 * of the mirror lookups (0.1 UV = 0.2 NDC on the clear look; 0.015 UV on the classic one) and the cliff taps. */
export const MIRROR_CULL_MARGIN = 0.3;
/** Half size of the box taken around a registered object's origin, in world units (cells): larger than any unit. */
export const MIRROR_CULL_RADIUS = 6;

const tracked = new Set<Object3D>();

/** Registers `object` as long as it is in a scene graph (three's 'added' / 'removed' events). */
export function trackMirrorCullable(object: Object3D): void {
  object.addEventListener('added', () => tracked.add(object));
  object.addEventListener('removed', () => tracked.delete(object));
}

const frustum = new Frustum();
const viewProjection = new Matrix4();
const corner = new Vector3();
const origin = new Vector3();
const hidden: Object3D[] = [];

/** NDC x/y box of `box` under `viewProjection`, into `out` [x0, y0, x1, y1]. */
function screenBox(box: Box3, out: number[]): void {
  out[0] = out[1] = Infinity;
  out[2] = out[3] = -Infinity;
  for (let i = 0; i < 8; i++) {
    corner
      .set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
      .applyMatrix4(viewProjection);
    out[0] = Math.min(out[0]!, corner.x);
    out[1] = Math.min(out[1]!, corner.y);
    out[2] = Math.max(out[2]!, corner.x);
    out[3] = Math.max(out[3]!, corner.y);
  }
}

const water: number[] = [0, 0, 0, 0];
const mirrored: number[] = [0, 0, 0, 0];
const objectBox = new Box3();

/** Whether a mirror whose surface lies in `waterBox` can be seen by `camera` at all. */
export function mirrorInView(camera: Camera, waterBox: Box3): boolean {
  if ((globalThis as { __hdMirrorCull?: boolean }).__hdMirrorCull === false) return true;
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  frustum.setFromProjectionMatrix(
    viewProjection,
    camera.coordinateSystem,
    (camera as Camera & { reversedDepth?: boolean }).reversedDepth,
  );
  return frustum.intersectsBox(waterBox);
}

/**
 * Runs `render` (one mirror render for `camera`, mirror plane at world height `planeY`) with the registered objects
 * whose reflections cannot reach the water's screen box hidden, and restores them after. Call after `mirrorInView`.
 */
export function withMirrorCull<T>(camera: Camera, planeY: number, waterBox: Box3, render: () => T): T {
  // Review switch (`globalThis.__hdMirrorCull = false`): the mirror draws everything, for same-frame comparisons.
  if ((globalThis as { __hdMirrorCull?: boolean }).__hdMirrorCull === false) return render();
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  screenBox(waterBox, water);
  const x0 = water[0]! - MIRROR_CULL_MARGIN,
    y0 = water[1]! - MIRROR_CULL_MARGIN,
    x1 = water[2]! + MIRROR_CULL_MARGIN,
    y1 = water[3]! + MIRROR_CULL_MARGIN;
  for (const object of tracked) {
    if (!object.visible) continue;
    origin.setFromMatrixPosition(object.matrixWorld);
    origin.y = 2 * planeY - origin.y;
    objectBox.min.set(origin.x - MIRROR_CULL_RADIUS, origin.y - MIRROR_CULL_RADIUS, origin.z - MIRROR_CULL_RADIUS);
    objectBox.max.set(origin.x + MIRROR_CULL_RADIUS, origin.y + MIRROR_CULL_RADIUS, origin.z + MIRROR_CULL_RADIUS);
    screenBox(objectBox, mirrored);
    if (mirrored[2]! < x0 || mirrored[0]! > x1 || mirrored[3]! < y0 || mirrored[1]! > y1) {
      object.visible = false;
      hidden.push(object);
    }
  }
  try {
    return render();
  } finally {
    for (const object of hidden) object.visible = true;
    hidden.length = 0;
  }
}
