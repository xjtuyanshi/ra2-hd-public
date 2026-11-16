/** Optional replacement for a grounded voxel footprint; distances are in local world units. */
export interface VoxelContactAO {
  /** Display-light transmission in the fully covered core. */
  transmission: number;
  /** Smooth outward falloff distance, following the body's axes. */
  softness: number;
  /** Fraction of the existing scene-aligned contact offset. */
  offset: number;
}

export function parseVoxelContactAO(value: unknown): VoxelContactAO {
  const v = value as VoxelContactAO | null;
  if (
    !v ||
    typeof v !== 'object' ||
    Array.isArray(v) ||
    !Number.isFinite(v.transmission) ||
    v.transmission < 0.1 ||
    v.transmission > 1 ||
    !Number.isFinite(v.softness) ||
    v.softness <= 0 ||
    v.softness > 0.5 ||
    !Number.isFinite(v.offset) ||
    v.offset < 0 ||
    v.offset > 1
  )
    throw new Error('Invalid voxel contact AO');
  return { transmission: v.transmission, softness: v.softness, offset: v.offset };
}

/** CPU twin of the rounded footprint's shader distance and smooth coverage. */
export function contactAOCoverage(x: number, z: number, hx: number, hz: number, softness: number): number {
  const radius = Math.min(hx, hz) * 0.18;
  const qx = Math.abs(x) - hx + radius,
    qz = Math.abs(z) - hz + radius;
  const distance = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - radius;
  const t = Math.max(0, Math.min(1, distance / softness));
  return 1 - t * t * (3 - 2 * t);
}
