import { Vector3 } from 'three/webgpu';
import type { EnergyOrbInstance, EnergyOrbStyle } from '../energyOrb';
import { flicker, SHAPE_SOFT, type SourceSpec } from '../lightField';
import { CARD_CLEARANCE, GROUND_DEPTH } from '../ra2/cardDepth';
import { IsoCamera, LEVEL_HEIGHT, PIXELS_PER_CELL_EDGE } from '../world';
import type { BuildingLightCamera, BuildingLightGate } from './buildingLights';
import type { LiveAnim } from './effects';
import type { LiveObject } from './liveView';

export interface BuildingEnergyPoolSpec {
  /** Foundation fractions `[fx, fz]` from top-left cell corner `(x0, y0)`. */
  at: readonly [number, number];
  /** Soft pool radius in world cells. */
  radius: number;
  /** Peak linear RGB irradiance at night (noon flat ground reference). */
  colour: readonly [number, number, number];
  /** Share of `colour` retained in full daylight (`0..1`, blending to `1` at night). */
  day: number;
  /** Share excluded from upright building facades outside their own interior (`1` prevents self/neighbour washout). */
  groundOnly: number;
}

export interface BuildingEnergyOrbSpec {
  /** Engine `AnimType` IDs that drive and are replaced by this effect (e.g. `['NAPOWR_A', 'NAPOWR_AD']`). */
  activeAnims: readonly string[];
  /** Frames in one active animation loop (used to normalize `anim.frame` across healthy and damaged ranges). */
  loopFrames: number;
  /** Engine animation frames per discrete procedural arc reseed. */
  stepFrames: number;
  /** Optional per-loop-frame discharge envelope (`0..1`, length `loopFrames`) measured from original art. */
  surgeCurve?: readonly number[];
  /** Screen offset `[dx, dy]` in engine pixels from the foundation top corner `(x0, y0)`. */
  offsetPixels: readonly [number, number];
  /** Optional screen offset `[dx, dy]` in engine pixels when the building is in its damaged body frame. */
  damagedOffsetPixels?: readonly [number, number];
  /** Native Z nearness in screen rows at the orb centre (`BUILDNGZ` baseline + clearance), healthy and damaged. */
  depthRows: number;
  damagedDepthRows?: number;
  /** Fallback camera-space push when `BUILDNGZ` native depth is disabled (`depthTemplate` absent). */
  fallbackPush?: number;
  /** Intensity & light-pool multiplier in the damaged state (`0..1`). */
  damagedGain: number;
  /** Electrical micro-flicker amplitude (`0..1`). */
  flicker: number;
  /** Fade-in duration in seconds when power turns on or construction finishes. */
  fadeIn: number;
  /** Coupled world-space `LightField` pool lighting ground, nearby sprites, and 3D vehicles. */
  lightPool: BuildingEnergyPoolSpec;
  /** Generic GPU shader style for `EnergyOrbLayer`. */
  style: EnergyOrbStyle;
}

/**
 * Measured 19-frame discharge profile of original `NAPOWR_A[0..18]`:
 * calm containment at frames `0, 16..18`, surging through `1..5` to primary discharge at `6` and secondary peak at `10`.
 */
export const NAPOWR_SURGE_CURVE: readonly number[] = Object.freeze([
  0.34, 0.58, 0.74, 0.78, 0.68, 0.84, 1.0, 0.86, 0.72, 0.82, 0.91, 0.82, 0.78, 0.8, 0.83, 0.69, 0.35, 0.37, 0.34,
]);

export const BUILDING_ENERGY_ORBS: Readonly<Record<string, BuildingEnergyOrbSpec>> = Object.freeze({
  NAPOWR: {
    activeAnims: ['NAPOWR_A', 'NAPOWR_AD'],
    loopFrames: 19,
    stepFrames: 2,
    surgeCurve: NAPOWR_SURGE_CURVE,
    // Measured on Build 13 `building:NAPOWR` frames 0 (healthy) and 1 (damaged, sagging +4 px down).
    offsetPixels: [20.6, 9.4],
    damagedOffsetPixels: [20.6, 13.4],
    // Least-squares plane over `buildngz.bin` (`[3, 2]` foundation, base 66): 87.1 rows clears the entire orb/pit by
    // +1.5..+8.9 rows while staying 8..16 rows behind 3D vehicles driving along the front roads.
    depthRows: 87.1,
    damagedDepthRows: 85.8,
    fallbackPush: 1.85,
    damagedGain: 0.56,
    flicker: 0.1,
    fadeIn: 0.45,
    lightPool: {
      at: [0.56, 0.58],
      radius: 2.65,
      colour: [0.48, 1.35, 7.2],
      day: 0.28,
      groundOnly: 1,
    },
    style: {
      radius: 19.5 / PIXELS_PER_CELL_EDGE,
      quadScale: 2.2,
      depthTilt: [0.2922 * Math.sqrt(3), 0.3267 * Math.sqrt(3)],
      glassShadow: [0.008, 0.024, 0.175],
      glassLit: [0.042, 0.135, 0.58],
      glassOpacity: 0.94,
      refraction: 0.22,
      plasmaMid: [0.065, 0.23, 0.9],
      plasmaHot: [0.56, 0.84, 1.68],
      rim: [0.24, 0.54, 1.52],
      fresnelStrength: 1.0,
      specularTint: [0.72, 0.88, 1.45],
      specularStrength: 1.0,
      arcCore: [2.35, 2.52, 3.25],
      arcWidthPixels: 0.68,
      arcGlow: [0.14, 0.38, 1.52],
      haloStrength: 1.0,
      // SE brick pylon & buttress overlap (`x = 74.1, y = 35.6` in frame px -> `(0.538, -0.092)` in radius units).
      occluder: { corner: [0.538, -0.092], from: -27, to: 90 },
      // Measured pit electrodes & front glowing emitter pad in orb-radius screen units (`x` right, `y` down).
      conductors: [
        [-1.04, 1.04],
        [-0.58, 1.54],
        [-0.08, 1.36],
        [0.22, 1.18],
      ],
    },
  },
});

/** Parse `?hd-bldgfx=1|0|on|off`; when omitted, follows `defaultEnabled` (`true` under `hd-fx=enhanced`). */
export function parseBuildingEnergyFx(value: string | null | undefined, defaultEnabled = false): boolean {
  if (value == null || value.trim() === '') return defaultEnabled;
  const normalized = value.trim().toLowerCase();
  if (normalized === '0' || normalized === 'off' || normalized === 'false') return false;
  if (normalized === '1' || normalized === 'on' || normalized === 'true') return true;
  return defaultEnabled;
}

export type EnergyOrbBuilding = Pick<
  LiveObject,
  | 'type'
  | 'kind'
  | 'x'
  | 'y'
  | 'z'
  | 'health'
  | 'buildState'
  | 'buildingFrame'
  | 'buildingDamaged'
  | 'activeAnim'
  | 'nativeHidden'
> &
  Partial<Pick<LiveObject, 'uid' | 'id'>>;

export interface BuildingEnergyOrbPlacement {
  key: string;
  orb: EnergyOrbInstance;
  source: SourceSpec;
}

const fixedView = new IsoCamera();
fixedView.update();
const defaultCamera: BuildingLightCamera = {
  right: new Vector3().setFromMatrixColumn(fixedView.camera.matrixWorld, 0),
  up: new Vector3().setFromMatrixColumn(fixedView.camera.matrixWorld, 1),
  toCamera: new Vector3().setFromMatrixColumn(fixedView.camera.matrixWorld, 2),
};

function hashString(key: string): number {
  let hash = 2166136261;
  for (const c of key) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return hash >>> 0;
}

function activeAnimAllowed(building: EnergyOrbBuilding, nativeDetail: 'ignore' | 'mirror' = 'ignore'): boolean {
  return building.activeAnim !== 'none' && !(nativeDetail === 'mirror' && building.activeAnim === 'detail');
}

export function energyOrbSurgeAtFrame(spec: BuildingEnergyOrbSpec, animFrame: number): number {
  const loop = Math.max(1, spec.loopFrames);
  const idx = ((Math.floor(animFrame) % loop) + loop) % loop;
  const curve = spec.surgeCurve;
  if (curve && curve.length > 0) return curve[idx % curve.length] ?? 0.75;
  return 0.65 + 0.35 * Math.sin((idx / loop) * Math.PI * 2);
}

export function findActiveEnergyAnim(
  spec: BuildingEnergyOrbSpec,
  nativeAnims: readonly LiveAnim[] | null | undefined,
): LiveAnim | null {
  if (!nativeAnims) return null;
  for (const anim of nativeAnims) {
    // The live bridge excludes invisible native animations before publishing LiveAnim entries.
    if (spec.activeAnims.includes(anim.type)) return anim;
  }
  return null;
}

/**
 * Determine whether `building` is currently eligible to render its shader energy orb (and therefore suppress its
 * replaced native/HD arc animation frames). Returns `null` whenever disabled, unpowered, under construction, selling,
 * destroyed, shrouded, or missing its active engine animation.
 */
export function resolveBuildingEnergyState(
  building: EnergyOrbBuilding,
  options: {
    enabled: boolean;
    sourceLights: number;
    nativeDetail?: 'ignore' | 'mirror';
    conditionYellow?: number;
    shrouded?: boolean;
    gate?: BuildingLightGate;
    nativeAnims?: readonly LiveAnim[] | null;
    fallbackFrame?: number;
  },
): { spec: BuildingEnergyOrbSpec; animFrame: number; damaged: boolean } | null {
  if (!options.enabled || !(options.sourceLights > 0)) return null;
  const spec = BUILDING_ENERGY_ORBS[building.type];
  if (
    !spec ||
    building.kind !== 'building' ||
    building.nativeHidden ||
    building.health <= 0 ||
    building.buildState === 'building' ||
    building.buildState === 'selling' ||
    options.shrouded
  ) {
    return null;
  }
  const detail = options.nativeDetail ?? 'ignore';
  if (!activeAnimAllowed(building, detail)) return null;
  if (options.gate ? !options.gate.allowed(building, true) : building.buildState !== 'done') return null;

  let animFrame = options.fallbackFrame ?? 0;
  let animDamaged = false;
  if (options.nativeAnims !== undefined && options.nativeAnims !== null) {
    const active = findActiveEnergyAnim(spec, options.nativeAnims);
    if (!active) return null;
    animFrame = active.frame ?? 0;
    animDamaged = active.type.endsWith('_AD') || animFrame >= spec.loopFrames;
  }

  const yellow = options.conditionYellow ?? 0.5;
  const damaged =
    building.buildingDamaged ?? (building.buildingFrame !== undefined ? building.buildingFrame > 0 : false);
  const isDamaged = damaged || building.health <= yellow || animDamaged;
  return { spec, animFrame, damaged: isDamaged };
}

/**
 * True only for the specific arc animation (`NAPOWR_A` / `NAPOWR_AD`) of a building whose shader energy orb is
 * actively drawing this frame; all other buildings and disabled states keep their original/HD animations untouched.
 */
export function shouldSuppressBuildingEnergyAnim(
  building: EnergyOrbBuilding,
  animType: string,
  options: {
    enabled: boolean;
    sourceLights: number;
    nativeDetail?: 'ignore' | 'mirror';
    conditionYellow?: number;
    shrouded?: boolean;
    gate?: BuildingLightGate;
    nativeAnims?: readonly LiveAnim[] | null;
  },
): boolean {
  const spec = BUILDING_ENERGY_ORBS[building.type];
  if (!spec || !spec.activeAnims.includes(animType)) return false;
  return resolveBuildingEnergyState(building, options) !== null;
}

/**
 * Build active `EnergyOrbInstance` and coupled `LightField` `SourceSpec` records for all eligible buildings in the
 * current snapshot.
 */
export function buildingEnergyOrbPlacements(
  buildings: readonly EnergyOrbBuilding[],
  settings: {
    enabled: boolean;
    sourceLights: number;
    night?: number;
    nativeDetail?: 'ignore' | 'mirror';
    nativeDepth?: boolean;
    logicFrame?: number;
    now: number;
  },
  foundation: (type: string) => readonly [number, number] | undefined,
  shrouded: (building: EnergyOrbBuilding) => boolean,
  nativeAnimsOf?: (building: EnergyOrbBuilding) => readonly LiveAnim[] | null,
  conditionYellow = 0.5,
  gate?: BuildingLightGate,
  camera: BuildingLightCamera = defaultCamera,
  fadeOf?: (key: string, spec: SourceSpec) => number,
): BuildingEnergyOrbPlacement[] {
  if (!settings.enabled || !(settings.sourceLights > 0)) return [];
  const out: BuildingEnergyOrbPlacement[] = [];
  const night = Math.min(1, Math.max(0, settings.night ?? 0));
  const fallbackFrame = Math.floor((settings.logicFrame ?? 0) / 2);

  for (const building of buildings) {
    if (!BUILDING_ENERGY_ORBS[building.type]) continue;
    const isShrouded = shrouded(building);
    const nativeAnims = nativeAnimsOf ? nativeAnimsOf(building) : null;
    const resolved = resolveBuildingEnergyState(building, {
      enabled: settings.enabled,
      sourceLights: settings.sourceLights,
      nativeDetail: settings.nativeDetail,
      conditionYellow,
      shrouded: isShrouded,
      gate,
      nativeAnims,
      fallbackFrame,
    });
    if (!resolved) continue;
    const size = foundation(building.type);
    if (!size) continue;

    const { spec, animFrame, damaged } = resolved;
    const [w, h] = size;
    const x0 = Math.floor(building.x / 256);
    const z0 = Math.floor(building.y / 256);
    const groundY = (building.z / 104) * LEVEL_HEIGHT;
    const key = `energy-orb:${building.uid ?? building.id ?? `${building.type}@${x0},${z0}`}`;
    const seed = (hashString(key) % 10000) / 10000;

    const loop = Math.max(1, spec.loopFrames);
    const loopFrame = ((Math.floor(animFrame) % loop) + loop) % loop;
    const animPhase = loopFrame / loop;
    const animStep = Math.floor(Math.max(0, animFrame) / Math.max(1, spec.stepFrames));
    const surge = energyOrbSurgeAtFrame(spec, animFrame);
    const damageFactor = damaged ? spec.damagedGain : 1;
    const elecFlicker = flicker(seed, settings.now, damaged ? Math.min(0.35, spec.flicker * 1.8) : spec.flicker);

    const pool = spec.lightPool;
    const daylight = pool.day + (1 - pool.day) * night;
    const poolGain = settings.sourceLights * daylight * damageFactor * (0.72 + 0.28 * surge);
    const source: SourceSpec = {
      x: x0 + pool.at[0] * w,
      z: z0 + pool.at[1] * h,
      groundY,
      colour: [pool.colour[0] * poolGain, pool.colour[1] * poolGain, pool.colour[2] * poolGain],
      radius: pool.radius,
      shape: SHAPE_SOFT,
      flicker: spec.flicker,
      seed,
      glow: null,
      glowSize: 0,
      groundOnly: pool.groundOnly,
      fadeIn: spec.fadeIn,
      fadeStart: gate?.fadeStart(building, true),
      ttl: 0.5,
    };
    const fade = fadeOf ? fadeOf(key, source) : 1;

    // Place orb centre on the foundation top-corner view plane `(x0, groundY, z0)` shifted by exact engine pixels.
    const [dxPx, dyPx] = damaged && spec.damagedOffsetPixels ? spec.damagedOffsetPixels : spec.offsetPixels;
    const centre = new Vector3(x0, groundY, z0)
      .addScaledVector(camera.right, dxPx / PIXELS_PER_CELL_EDGE)
      .addScaledVector(camera.up, -dyPx / PIXELS_PER_CELL_EDGE);
    const rows = damaged && spec.damagedDepthRows !== undefined ? spec.damagedDepthRows : spec.depthRows;
    const push = settings.nativeDepth !== false ? rows * GROUND_DEPTH + CARD_CLEARANCE : (spec.fallbackPush ?? 1.85);
    const style =
      settings.nativeDepth !== false ? spec.style : { ...spec.style, depthTilt: [0, 0] as const };

    out.push({
      key,
      source,
      orb: {
        centre,
        style,
        push,
        seed,
        animPhase,
        animStep,
        surge,
        intensity: fade * damageFactor * elecFlicker,
      },
    });
  }
  return out;
}
