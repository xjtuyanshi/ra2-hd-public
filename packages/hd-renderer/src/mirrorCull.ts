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
/** World radius about the origin that holds everything `object` draws, for objects that know theirs. */
const radii = new WeakMap<Object3D, () => number>();

/**
 * Per-object bounds (`trackMirrorCullable`'s `radius`) instead of MIRROR_CULL_RADIUS. In the staged 600-unit battle
 * the fixed 6-cell box (a 12-cell square around a unit about one cell wide) kept 421 of 713 vehicle part draws in the
 * mirror render beside a lake (perfopt2, 2026-11-24): every unit within six cells of the water's screen box, plus the
 * margin. A bound that holds the object at any facing drops only texels no water fragment reads, as the box did.
 * `setMirrorCullBounds(false)` is the kill switch (every object gets the fixed box again).
 */
let objectBounds = true;
export function setMirrorCullBounds(enabled: boolean): void {
  objectBounds = enabled;
}

/**
 * Registers `object` as long as it is in a scene graph (three's 'added' / 'removed' events). `radius`, when given,
 * returns a world radius about the object's origin that contains all it draws (a non-finite or larger value than
 * MIRROR_CULL_RADIUS falls back to that).
 */
export function trackMirrorCullable(object: Object3D, radius?: () => number): void {
  object.addEventListener('added', () => tracked.add(object));
  object.addEventListener('removed', () => tracked.delete(object));
  if (radius) radii.set(object, radius);
}

function cullRadius(object: Object3D): number {
  const radius = objectBounds ? radii.get(object)?.() : undefined;
  return radius !== undefined && radius >= 0 && radius < MIRROR_CULL_RADIUS ? radius : MIRROR_CULL_RADIUS;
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

/** Side of the screen grid of `MirrorWaterCells`, in tiles. */
const GRID = 64;

/**
 * Where on screen the water of a mirror is: its cells as world rectangles (x0, z0, x1, z1 at height y), rasterised into
 * a coarse screen grid whenever the camera changes. A union box of all water of a map covers most of it (lakes and
 * sea at both ends), so it left nearly every unit in the mirror; the grid keeps only units near water on screen.
 */
export class MirrorWaterCells {
  private readonly grid = new Uint8Array(GRID * GRID);
  private readonly key = new Float64Array(16).fill(NaN);
  /** NDC range the grid covers on each axis: the screen widened by the margin. */
  private readonly span = 1 + MIRROR_CULL_MARGIN;

  /** `rects`: x0, z0, x1, z1, y per water cell (world units). */
  constructor(private readonly rects: Float32Array) {}

  /** Grid tile range [c0, r0, c1, r1] of an NDC box (clamped), or null when it is outside the grid. */
  private tiles(x0: number, y0: number, x1: number, y1: number, out: number[]): boolean {
    const s = this.span;
    if (x1 < -s || x0 > s || y1 < -s || y0 > s) return false;
    const t = (v: number) => Math.min(GRID - 1, Math.max(0, Math.floor(((v + s) / (2 * s)) * GRID)));
    out[0] = t(x0);
    out[1] = t(y0);
    out[2] = t(x1);
    out[3] = t(y1);
    return true;
  }

  private update(): void {
    const e = viewProjection.elements;
    let same = true;
    for (let i = 0; i < 16; i++) if (this.key[i] !== e[i]) same = false;
    if (same) return;
    for (let i = 0; i < 16; i++) this.key[i] = e[i]!;
    this.grid.fill(0);
    const r = this.rects;
    const range = [0, 0, 0, 0];
    for (let i = 0; i < r.length; i += 5) {
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (let k = 0; k < 4; k++) {
        corner.set(k & 1 ? r[i + 2]! : r[i]!, r[i + 4]!, k & 2 ? r[i + 3]! : r[i + 1]!).applyMatrix4(viewProjection);
        x0 = Math.min(x0, corner.x);
        y0 = Math.min(y0, corner.y);
        x1 = Math.max(x1, corner.x);
        y1 = Math.max(y1, corner.y);
      }
      if (!this.tiles(x0, y0, x1, y1, range)) continue;
      for (let row = range[1]!; row <= range[3]!; row++)
        for (let column = range[0]!; column <= range[2]!; column++) this.grid[row * GRID + column] = 1;
    }
  }

  /** Whether water may be on screen within the NDC box (already widened by the margin). Call after `update`. */
  reaches(x0: number, y0: number, x1: number, y1: number): boolean {
    const range = reachRange;
    if (!this.tiles(x0, y0, x1, y1, range)) return false;
    for (let row = range[1]!; row <= range[3]!; row++)
      for (let column = range[0]!; column <= range[2]!; column++) if (this.grid[row * GRID + column]) return true;
    return false;
  }

  /** Brings the grid to the camera of `viewProjection` (set by withMirrorCull). */
  prepare(): void {
    this.update();
  }
}
const reachRange = [0, 0, 0, 0];

/**
 * Runs `render` (one mirror render for `camera`, mirror plane at world height `planeY`) with the registered objects
 * whose reflections cannot reach the water's screen box (and, given `cells`, any water cell's screen box) hidden, and
 * restores them after. Call after `mirrorInView`.
 */
export function withMirrorCull<T>(
  camera: Camera,
  planeY: number,
  waterBox: Box3,
  render: () => T,
  cells?: MirrorWaterCells,
): T {
  // Review switch (`globalThis.__hdMirrorCull = false`): the mirror draws everything, for same-frame comparisons.
  if ((globalThis as { __hdMirrorCull?: boolean }).__hdMirrorCull === false) return render();
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  screenBox(waterBox, water);
  const x0 = water[0]! - MIRROR_CULL_MARGIN,
    y0 = water[1]! - MIRROR_CULL_MARGIN,
    x1 = water[2]! + MIRROR_CULL_MARGIN,
    y1 = water[3]! + MIRROR_CULL_MARGIN;
  cells?.prepare();
  for (const object of tracked) {
    if (!object.visible) continue;
    origin.setFromMatrixPosition(object.matrixWorld);
    origin.y = 2 * planeY - origin.y;
    const r = cullRadius(object);
    objectBox.min.set(origin.x - r, origin.y - r, origin.z - r);
    objectBox.max.set(origin.x + r, origin.y + r, origin.z + r);
    screenBox(objectBox, mirrored);
    if (
      mirrored[2]! < x0 ||
      mirrored[0]! > x1 ||
      mirrored[3]! < y0 ||
      mirrored[1]! > y1 ||
      (cells &&
        !cells.reaches(
          mirrored[0]! - MIRROR_CULL_MARGIN,
          mirrored[1]! - MIRROR_CULL_MARGIN,
          mirrored[2]! + MIRROR_CULL_MARGIN,
          mirrored[3]! + MIRROR_CULL_MARGIN,
        ))
    ) {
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
