/** Optional replacement for a grounded voxel footprint; distances are in local world units. */
export interface VoxelContactAOCast {
  transmission: number;
  length: number;
  spread: number;
  fade: number;
  /**
   * 'sweep' (default) sweeps the rounded footprint inside the contact quad. 'geometry' instead projects every part
   * (hull, turret, barrel) onto the ground along the scene's shadow direction with four penumbra twins, so the cast
   * shadow carries the real outline and turns with the turret; length, spread and fade then do not apply.
   * 'parts' keeps the hull's sweep and adds the turret and barrel inside the same contact quad as analytic shapes
   * (a swept rounded box and a capsule) projected along the scene's shadow direction: one draw, smooth edges of
   * `penumbra` local units (never under about a screen pixel), and the barrel turns with the turret.
   */
  shape?: 'sweep' | 'geometry' | 'parts';
  /**
   * 'geometry': penumbra twin offset in cells (default: the engine-style SHADOW_PENUMBRA). 'parts': edge width of the
   * turret and barrel shapes in local units (default 0.04).
   */
  penumbra?: number;
  /** 'parts' only: display-light transmission of the barrel's line (default: transmission), so it can read denser. */
  barrel?: number;
  /**
   * 'parts' only: draw the turret and barrel with the hull cast's own edge, fade and darkness, so hull, turret and
   * barrel read as one soft shadow (their union). Each shape point takes the sweep step `t` of its distance from the
   * footprint over `length` (clamped to 1): edge `softness * (1 + spread * t)`, strength `1 - fade * t`, the cast's
   * transmission. `true` (= 1) takes that profile whole, so `penumbra` and `barrel` do not apply; a number in [0, 1]
   * interpolates every term from the separate line (`penumbra` edge, full strength, `barrel` transmission) towards it,
   * e.g. 0.5 keeps a soft barrel shadow that still reaches its full length and reads a little darker than the hull's
   * fading penumbra. `false` and 0 are the separate line.
   */
  blend?: boolean | number;
  /**
   * Length factor on the scene's ground-shadow shear for the 'geometry' shape (default 1, the engine's short shadow).
   * The direction never changes, so the cast keeps lining up with every other shadow of the scene.
   */
  stretch?: number;
  /**
   * 'parts' only: the cast matches the building shadows of the same frame. The hull's sweep reaches as far as the
   * body's height projects along the scene's shadow shear (times `stretch`) instead of `length`, so hull, turret and
   * barrel are one projection of the vehicle; hull, turret and barrel darken by the scene's SHP shadow opacity (the
   * enhanced look's building shadows, the engine's half shadow in the faithful look) instead of `transmission` and
   * `barrel`. Edges still follow `softness`, `spread`, `fade`, `penumbra` and `blend`.
   */
  scene?: boolean;
}

export interface VoxelContactAO {
  /** Display-light transmission in the fully covered core. */
  transmission: number;
  /** Smooth outward falloff distance, following the body's axes. */
  softness: number;
  /** Fraction of the existing scene-aligned contact offset. */
  offset: number;
  /** Optional sweep along the scene's ground-shadow direction. */
  cast?: VoxelContactAOCast;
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
  const cast = v.cast;
  if (
    cast !== undefined &&
    (!cast ||
      typeof cast !== 'object' ||
      Array.isArray(cast) ||
      !Number.isFinite(cast.transmission) ||
      cast.transmission < 0.1 ||
      cast.transmission > 1 ||
      !Number.isFinite(cast.length) ||
      cast.length <= 0 ||
      cast.length > 1 ||
      !Number.isFinite(cast.spread) ||
      cast.spread < 0 ||
      cast.spread > 4 ||
      !Number.isFinite(cast.fade) ||
      cast.fade < 0 ||
      cast.fade > 1 ||
      (cast.shape !== undefined && cast.shape !== 'sweep' && cast.shape !== 'geometry' && cast.shape !== 'parts') ||
      (cast.blend !== undefined &&
        typeof cast.blend !== 'boolean' &&
        (typeof cast.blend !== 'number' || !Number.isFinite(cast.blend) || cast.blend < 0 || cast.blend > 1)) ||
      (cast.barrel !== undefined && (!Number.isFinite(cast.barrel) || cast.barrel < 0.1 || cast.barrel > 1)) ||
      (cast.penumbra !== undefined && (!Number.isFinite(cast.penumbra) || cast.penumbra < 0 || cast.penumbra > 0.25)) ||
      (cast.stretch !== undefined && (!Number.isFinite(cast.stretch) || cast.stretch < 0.5 || cast.stretch > 4)) ||
      (cast.scene !== undefined && typeof cast.scene !== 'boolean'))
  )
    throw new Error('Invalid voxel contact AO cast');
  return {
    transmission: v.transmission,
    softness: v.softness,
    offset: v.offset,
    ...(cast ? { cast: { ...cast } } : {}),
  };
}

export const CONTACT_AO_CAST_TAPS = 12;

/** The cast is drawn by projected part twins instead of the contact quad's sweep. */
export function contactAOGeometryCast(ao: VoxelContactAO | undefined): boolean {
  return ao?.cast?.shape === 'geometry';
}

/** The cast adds the turret and barrel as analytic projected shapes inside the contact quad. */
export function contactAOPartsCast(ao: VoxelContactAO | undefined): boolean {
  return ao?.cast?.shape === 'parts';
}

/** Conservative local padding, independent of facing, shared by geometry and clearance sampling. */
export function contactAOExtent(ao: VoxelContactAO): number {
  return ao.cast && !contactAOGeometryCast(ao) ? ao.cast.length + ao.softness * (1 + ao.cast.spread) : ao.softness;
}

/** CPU twin of the rounded footprint's shader distance and smooth coverage. */
export function contactAOCoverage(x: number, z: number, hx: number, hz: number, softness: number): number {
  const radius = Math.min(hx, hz) * 0.18;
  const qx = Math.abs(x) - hx + radius,
    qz = Math.abs(z) - hz + radius;
  const distance = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - radius;
  const t = Math.max(0, Math.min(1, distance / Math.max(softness, 0.00001)));
  return 1 - t * t * (3 - 2 * t);
}

/** CPU twin of the fixed-tap cast; direction is the normalised world direction in the footprint's local basis. */
export function contactAOCastCoverage(
  x: number,
  z: number,
  hx: number,
  hz: number,
  softness: number,
  direction: readonly [number, number],
  cast?: VoxelContactAOCast,
): number {
  if (!cast || cast.shape === 'geometry') return 0;
  let coverage = 0;
  for (let i = 0; i < CONTACT_AO_CAST_TAPS; i++) {
    const t = i / (CONTACT_AO_CAST_TAPS - 1);
    coverage = Math.max(
      coverage,
      contactAOCoverage(
        x - t * cast.length * direction[0],
        z - t * cast.length * direction[1],
        hx,
        hz,
        softness * (1 + cast.spread * t),
      ) *
        (1 - cast.fade * t),
    );
  }
  return coverage;
}

/** Both light shares attenuate each term before their independent transmittances compose. */
export function contactAOOpacity(core: number, cast: number, ao: VoxelContactAO, lightShare = 1): number {
  const oCore = (1 - ao.transmission ** 2.2) * lightShare * core;
  const oCast = ao.cast && !contactAOGeometryCast(ao) ? (1 - ao.cast.transmission ** 2.2) * lightShare * cast : 0;
  return oCore + (1 - oCore) * oCast;
}

/**
 * Turret and barrel of a 'parts' cast in the contact quad's local frame: the turret as a rounded box swept from its
 * projected base centre to its projected top centre, the barrel as a capsule between its projected ends.
 */
export interface ContactAOParts {
  /** Projected turret base (x, z) and top (x, z) centres; null without a turret. */
  turret: [number, number, number, number] | null;
  /** Turret half extents along its own axis and across it, then that axis as (cos, sin). */
  turretBox: [number, number, number, number];
  /** Projected barrel ends (x0, z0, x1, z1); null without a barrel. */
  barrel: [number, number, number, number] | null;
  barrelRadius: number;
}

/** Signed distance to a rounded box of half extents (hx, hz) and axis (c, s) centred on (cx, cz). */
export function contactAOTurretDistance(
  x: number,
  z: number,
  cx: number,
  cz: number,
  box: ContactAOParts['turretBox'],
): number {
  const [hx, hz, c, s] = box;
  const dx = x - cx,
    dz = z - cz;
  const radius = Math.min(hx, hz) * 0.3;
  const qx = Math.abs(dx * c + dz * s) - hx + radius,
    qz = Math.abs(-dx * s + dz * c) - hz + radius;
  return Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - radius;
}

/** Signed distance to the barrel capsule. */
export function contactAOBarrelDistance(x: number, z: number, barrel: readonly number[], radius: number): number {
  const [x0, z0, x1, z1] = barrel as [number, number, number, number];
  const bx = x1 - x0,
    bz = z1 - z0;
  const t = Math.max(0, Math.min(1, ((x - x0) * bx + (z - z0) * bz) / Math.max(bx * bx + bz * bz, 1e-12)));
  return Math.hypot(x - x0 - bx * t, z - z0 - bz * t) - radius;
}

/** Weight of the hull sweep's profile in the 'parts' shapes: `blend` as a number in [0, 1] (true = 1). */
export function contactAOBlendAmount(cast: VoxelContactAOCast | undefined): number {
  const blend = cast?.blend;
  return blend === true ? 1 : typeof blend === 'number' ? Math.max(0, Math.min(1, blend)) : 0;
}

/** Display-light transmission of the barrel line: `barrel` moved towards the cast's own by the blend amount. */
export function contactAOBarrelTransmission(cast: VoxelContactAOCast): number {
  const amount = contactAOBlendAmount(cast);
  return (cast.barrel ?? cast.transmission) * (1 - amount) + cast.transmission * amount;
}

/** Taps along the turret's projected height; the shader uses the same count. */
export const CONTACT_AO_TURRET_TAPS = 4;

/** Centred smooth edge of width `edge` (the shader widens it to at least about a screen pixel). */
function edgeCoverage(distance: number, edge: number): number {
  const t = Math.max(0, Math.min(1, (distance + edge / 2) / Math.max(edge, 1e-5)));
  return 1 - t * t * (3 - 2 * t);
}

/**
 * 'blend' edge of the 'parts' shapes, the hull sweep's own profile: hx/hz are the footprint's half extents, and the
 * point's distance from it over the cast length gives the sweep step whose edge and fade apply.
 */
export interface ContactAOPartsBlend {
  hx: number;
  hz: number;
  softness: number;
  cast: VoxelContactAOCast;
  /** The cast direction in the footprint's local basis (its length scales the sweep reach); default unit. */
  direction?: readonly [number, number];
}

/** Sweep step of a local point for a 'blend' parts cast: its footprint distance over the cast length, in [0, 1]. */
export function contactAOBlendStep(x: number, z: number, blend: ContactAOPartsBlend): number {
  const radius = Math.min(blend.hx, blend.hz) * 0.18;
  const qx = Math.abs(x) - blend.hx + radius,
    qz = Math.abs(z) - blend.hz + radius;
  const distance = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - radius;
  const reach = blend.cast.length * (blend.direction ? Math.hypot(blend.direction[0], blend.direction[1]) : 1);
  return Math.max(0, Math.min(1, distance / Math.max(reach, 1e-5)));
}

/** CPU twin of the 'parts' shapes: turret and barrel coverage at a local point. */
export function contactAOPartsCoverage(
  x: number,
  z: number,
  parts: ContactAOParts,
  edge: number,
  blend?: ContactAOPartsBlend,
): { turret: number; barrel: number } {
  let cover = (distance: number): number => edgeCoverage(distance, edge);
  const amount = blend ? contactAOBlendAmount(blend.cast) : 0;
  if (blend && amount > 0) {
    // One smooth edge whose terms move from the separate line's (centred, `edge` wide, full strength) to the hull
    // sweep's at this sweep step (starting at the shape, its own width, faded).
    const t = contactAOBlendStep(x, z, blend);
    const swept = Math.max(blend.softness * (1 + blend.cast.spread * t), 0.00001);
    // Edge widths interpolate geometrically: the line's is a pixel, the sweep's ten, and half way should read as soft
    // but still as a line (an arithmetic mean is already as blurred as the sweep at game scale).
    const width = Math.max(Math.max(edge, 0.00001) ** (1 - amount) * swept ** amount, 0.00001);
    const start = -0.5 * (1 - amount) * width;
    const strength = 1 - blend.cast.fade * t * amount;
    cover = (distance) => {
      const s = Math.max(0, Math.min(1, (distance - start) / width));
      return (1 - s * s * (3 - 2 * s)) * strength;
    };
  }
  let turret = 0;
  if (parts.turret) {
    const [ax, az, bx, bz] = parts.turret;
    for (let i = 0; i < CONTACT_AO_TURRET_TAPS; i++) {
      const t = i / (CONTACT_AO_TURRET_TAPS - 1);
      turret = Math.max(
        turret,
        cover(contactAOTurretDistance(x, z, ax + (bx - ax) * t, az + (bz - az) * t, parts.turretBox)),
      );
    }
  }
  const barrel = parts.barrel ? cover(contactAOBarrelDistance(x, z, parts.barrel, parts.barrelRadius)) : 0;
  return { turret, barrel };
}

/**
 * Light-weighted opacity of the whole stack: the cast is the stronger of the hull/turret cast and the barrel line
 * (one darkening, never doubled where they overlap), composed with the core as an independent transmittance.
 */
export function contactAOPartsOpacity(
  core: number,
  sweep: number,
  parts: { turret: number; barrel: number },
  ao: VoxelContactAO,
  lightShare = 1,
): number {
  const oCore = (1 - ao.transmission ** 2.2) * lightShare * core;
  const cast = ao.cast!;
  const oCast = (1 - cast.transmission ** 2.2) * lightShare * Math.max(sweep, parts.turret);
  const oBarrel = (1 - contactAOBarrelTransmission(cast) ** 2.2) * lightShare * parts.barrel;
  return oCore + (1 - oCore) * Math.max(oCast, oBarrel);
}
