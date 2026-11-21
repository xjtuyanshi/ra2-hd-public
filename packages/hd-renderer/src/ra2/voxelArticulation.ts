import { Matrix3, type Object3D } from 'three/webgpu';
import { uniform } from 'three/tsl';
import type { ShaderNode } from '../tsl';

/** Owned by the voxel root; read live so direct joint rotations and geometry swaps need no pose notification. */
export interface VoxelArticulation {
  joint?: Object3D;
}

export function voxelRelativeYaw(object: Object3D | null | undefined): number {
  const source = (object as { source?: Object3D } | null | undefined)?.source ?? object;
  const articulation = source?.userData.voxelArticulation as VoxelArticulation | undefined;
  const yaw = articulation?.joint?.rotation.y;
  return yaw !== undefined && Number.isFinite(yaw) ? yaw : 0;
}

/** A per-object uniform of shared main, opacity, native-depth and source-colour reflection graphs. */
export const meshRelativeYaw: ShaderNode = uniform(0)
  .setName('voxelRelativeYaw')
  .onObjectUpdate(({ object }: { object?: Object3D | null }) => voxelRelativeYaw(object));

/**
 * Owned by the voxel root: the inverse of the body tilt its updateMatrix applied after the yaw (ramp tilt from the
 * host, or the ground's own). Identity on level ground.
 */
export interface VoxelSurfaceTilt {
  inverse: Matrix3;
}

const LEVEL_TILT = new Matrix3();

export function voxelSurfaceUntilt(object: Object3D | null | undefined): Matrix3 {
  const source = (object as { source?: Object3D } | null | undefined)?.source ?? object;
  return (source?.userData.voxelSurfaceTilt as VoxelSurfaceTilt | undefined)?.inverse ?? LEVEL_TILT;
}

/**
 * Per-object rotation that takes a world-space offset of a tilted body back to the level body the pages were baked
 * from. Page lookups use it so the baked picture stays on the mesh and tilts with it, the way the engine draws the
 * voxel through its ramp matrix; without it a tilted mesh only cut a window out of the level picture.
 */
export const meshSurfaceUntilt: ShaderNode = uniform(new Matrix3())
  .setName('voxelSurfaceUntilt')
  .onObjectUpdate(({ object }: { object?: Object3D | null }) => voxelSurfaceUntilt(object));
