import { parseVoxelContactAO, type VoxelContactAO } from './voxelContactAO';
import { parseSmoothVoxelOverride, smoothVoxelOptions, type SmoothVoxelOptions } from './voxelSmooth';

/** Renderer-independent projection contract and CPU twins of the shader's coordinate math. */
export type ProjectionPartName = 'body' | 'turret';
export type Point2 = [number, number];
export type Point3 = [number, number, number];
export type ProjectionJacobian = [Point3, Point3];

export interface VoxelHouseTone {
  /** OKLab lightness L' = a + b * L**p; `[a, b]` means p = 1. */
  lightness: Point2 | Point3;
  /** OKLab chroma factor: a number, or `[c0, c1]` for c0 + c1 * L' (brighter paints keep more chroma). */
  chroma: number | Point2;
  gamma: number;
  /**
   * Optional hue band `[centre, halfWidth, shift, lightness]` (degrees, degrees, degrees, factor): paints whose OKLab hue
   * lies within `halfWidth` of `centre` are rotated by up to `shift` and their toned lightness scaled by up to
   * `lightness`, with a smooth falloff to none at the band edge (e.g. a lemon ramp to gold without touching red).
   */
  hue?: [number, number, number, number];
}

/** Hue band weight from the cosine of the hue distance: smoothstep from cos(halfWidth) to 1; achromatic paints get 0. */
export function houseHueWeight(a: number, b: number, hue: readonly [number, number, number, number]): number {
  const centre = (hue[0] * Math.PI) / 180;
  const edge = Math.cos((hue[1] * Math.PI) / 180);
  const cosd = (a * Math.cos(centre) + b * Math.sin(centre)) / Math.max(Math.hypot(a, b), 1e-6);
  const t = Math.min(1, Math.max(0, (cosd - edge) / (1 - edge)));
  return t * t * (3 - 2 * t);
}

/** Normalised tone coefficients: lightness (a, b, p) and chroma (c0, c1). */
export function houseToneCoefficients(tone: VoxelHouseTone): { lightness: Point3; chroma: Point2 } {
  const [a, b, p = 1] = tone.lightness;
  const chroma: Point2 = typeof tone.chroma === 'number' ? [tone.chroma, 0] : tone.chroma;
  return { lightness: [a, b, p], chroma };
}

/** Linear sRGB / OKLab matrices; shared with the shader to keep the tone contract identical. */
export const OKLAB_LMS: readonly Point3[] = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
export const OKLAB_LAB: readonly Point3[] = [
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.808675766],
];
export const OKLAB_INVERSE_LAB: readonly Point3[] = [
  [1, 0.3963377774, 0.2158037573],
  [1, -0.1055613458, -0.0638541728],
  [1, -0.0894841775, -1.291485548],
];
export const OKLAB_INVERSE_LMS: readonly Point3[] = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.707614701],
];

/** CPU twin of the hue-dependent base paint tone, before diffuse light and white specular. */
export function toneHouseColour(rgbLinear: Point3, tone: VoxelHouseTone): Point3 {
  const transform = (matrix: readonly Point3[], v: number[]) =>
    matrix.map((row) => row.reduce((sum, n, i) => sum + n * v[i]!, 0));
  const { lightness, chroma } = houseToneCoefficients(tone);
  const lab = transform(OKLAB_LAB, transform(OKLAB_LMS, rgbLinear).map(Math.cbrt));
  lab[0] = Math.max(0, Math.min(1, lightness[0] + lightness[1] * Math.pow(Math.max(lab[0]!, 0), lightness[2])));
  // hue band weight from the input hue, as the shader does (the chroma factor may zero a/b)
  const w = tone.hue ? houseHueWeight(lab[1]!, lab[2]!, tone.hue) : 0;
  const factor = Math.max(0, chroma[0] + chroma[1] * lab[0]);
  lab[1]! *= factor;
  lab[2]! *= factor;
  if (tone.hue) {
    const s = (w * tone.hue[2] * Math.PI) / 180;
    const [a, b] = [lab[1]!, lab[2]!];
    lab[1] = a * Math.cos(s) - b * Math.sin(s);
    lab[2] = a * Math.sin(s) + b * Math.cos(s);
    lab[0] = Math.min(1, lab[0]! * (1 + w * (tone.hue[3] - 1)));
  }
  return transform(
    OKLAB_INVERSE_LMS,
    transform(OKLAB_INVERSE_LAB, lab).map((n) => n * n * n),
  ).map((n) => Math.max(0, n)) as Point3;
}

export interface ProjectionFrame {
  k: number;
  facing: number;
  /** Atlas pixels, top-left origin; may lie outside the cropped rect. */
  pivot: Point2;
  rect: [number, number, number, number];
}

export interface ProjectionPartEmission {
  mask: string;
  format?: 'r8-linear';
  channel?: 'r';
  tint: Point3;
  levels: number[];
  driver: 'charge-turret-index';
}

export interface ProjectionPartManifest {
  colour: string;
  paint: string;
  size: Point2;
  frames: ProjectionFrame[];
  /**
   * Other colour pages of the same frames (same size, rects, pivots and paint page), by variant name: what a game
   * policy draws the part with in another state of the object (a harvester's bin by its load, a charge turret, or an
   * empty missile rack). Absent: the part has one look. A variant a part does not name is drawn with `colour`.
   */
  variants?: Record<string, string>;
  /** Optional per-variant paint atlases (same size and frame rects as `paint`), keyed by variant name. */
  variantPaint?: Record<string, string>;
  /** Optional per-variant 8-layer receiver-shadow atlases, keyed by variant name. */
  variantShadows?: Record<string, string[]>;
  /** Optional per-part linear R8 self-emission mask driven by an engine state index (e.g. SREF prism charge). */
  emission?: ProjectionPartEmission;
  /** Eight linear receiver-factor atlases, at positive joint.rotation.y = i * 2pi/8; same layout as colour. */
  shadow?: { layers: string[] };
}

/** Candidate baked turret variant names for a non-zero engine turret index (`charge-N` primary, `turret-N` alias). */
export function turretChargeVariantCandidates(turretIndex: number | undefined): readonly string[] {
  if (turretIndex === undefined || !Number.isInteger(turretIndex) || turretIndex <= 0 || turretIndex > 18) return [];
  return [`charge-${turretIndex}`, `turret-${turretIndex}`];
}

/** Per-instance emission intensity for a charge turret index (`0` when uncharged or driver absent). */
export function chargeEmissionLevel(
  emission: ProjectionPartEmission | undefined,
  turretIndex: number | undefined,
): number {
  if (!emission || emission.driver !== 'charge-turret-index' || emission.levels.length === 0) return 0;
  const idx =
    turretIndex !== undefined && Number.isInteger(turretIndex) && turretIndex >= 0
      ? Math.min(emission.levels.length - 1, turretIndex)
      : 0;
  return emission.levels[idx] ?? 0;
}

/** Variant names are lower-case words: they become part of cache keys and file names. */
export function projectionVariantName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
}

export interface VoxelProjectionManifest {
  version: 1;
  type: string;
  frames: 16 | 32;
  facingStep: number;
  scale: number;
  jacobian: ProjectionJacobian;
  house: { first: 16; count: 16; tone?: VoxelHouseTone } | null;
  parts: { body?: ProjectionPartManifest; turret?: ProjectionPartManifest };
  /**
   * Page exposure: the colour pages store their sRGB values divided by this number and the shader multiplies it back
   * before decoding (house paint is not on the colour pages and is not scaled). A page drawn from bakes at the bake
   * level cannot hold anything brighter than the bake's white, so a light hull's top faces stop at
   * 255 x level / levelRef on screen while the original reaches white; a page stored with headroom keeps them.
   * Absent (every manifest written before this field existed): 1.
   */
  exposure?: number;
  /** Optional threshold (0 < cutout <= 1): discard below it, fully project survivors; absent retains mixing. */
  cutout?: number;
  /** Optional soft ground footprint; absent preserves the original contact shadow. */
  contactAO?: VoxelContactAO;
  /**
   * 'baked': the pages carry their own complete form light (offline renders of the voxel mesh with sun, bevels,
   * seams and glints, see packages/ra2-assets/python/vehicle_pages.py). The renderer then adds none of its mesh form
   * terms (formShade, formAO, contrast, spec, house paint shade/glint, relight) on top; the scene's light level,
   * night, local lights and shadows still apply. Absent: image-model redraws that get those terms.
   */
  shading?: 'baked';
  /** Per-type mesh options, merged over the session options only for a successfully loaded page set. */
  smooth?: Readonly<Partial<SmoothVoxelOptions>>;
  registration: { part: ProjectionPartName; k: number; iou: number; scale: number; dx: number; dy: number }[];
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function tuple(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(finite);
}

/** Only relative asset paths within the projection directory are accepted. */
export function projectionPath(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[\w-]+\/)*[\w.-]+$/.test(value) && !value.split('/').includes('..');
}

export function parseVoxelProjectionManifest(
  value: unknown,
  requiredParts: readonly ProjectionPartName[] = ['body'],
): VoxelProjectionManifest {
  const m = record(value, 'voxel projection manifest');
  if (m.version !== 1 || typeof m.type !== 'string' || !m.type) throw new Error('Invalid projection version/type');
  if ((m.frames !== 16 && m.frames !== 32) || m.facingStep !== 256 / m.frames)
    throw new Error('Invalid projection frame count/step');
  if (!finite(m.scale) || m.scale <= 0) throw new Error('Invalid projection scale');
  if (!Array.isArray(m.jacobian) || m.jacobian.length !== 2 || !m.jacobian.every((row) => tuple(row, 3)))
    throw new Error('Invalid projection Jacobian');
  if (m.house !== null) {
    const house = record(m.house, 'projection house ramp');
    if (house.first !== 16 || house.count !== 16) throw new Error('Invalid projection house ramp');
    if (house.tone !== undefined) {
      const tone = record(house.tone, 'projection house tone');
      const chroma = finite(tone.chroma) ? [tone.chroma] : tuple(tone.chroma, 2) ? tone.chroma : null;
      if (
        !(tuple(tone.lightness, 2) || tuple(tone.lightness, 3)) ||
        tone.lightness[0]! < -1 ||
        tone.lightness[0]! > 1 ||
        tone.lightness[1]! <= 0 ||
        tone.lightness[1]! > 2 ||
        (tone.lightness.length === 3 && (tone.lightness[2]! <= 0 || tone.lightness[2]! > 4)) ||
        !chroma ||
        chroma.some((c) => c < 0 || c > 2) ||
        !finite(tone.gamma) ||
        tone.gamma <= 0 ||
        tone.gamma > 4 ||
        (tone.hue !== undefined &&
          (!tuple(tone.hue, 4) ||
            tone.hue[0]! < 0 ||
            tone.hue[0]! > 360 ||
            tone.hue[1]! <= 0 ||
            tone.hue[1]! >= 180 ||
            tone.hue[2]! < -180 ||
            tone.hue[2]! > 180 ||
            tone.hue[3]! <= 0 ||
            tone.hue[3]! > 2))
      )
        throw new Error('Invalid projection house tone');
    }
  }
  const parts = record(m.parts, 'projection parts');
  for (const name of requiredParts) {
    if (!parts[name]) throw new Error(`Missing projection part: ${name}`);
  }
  if (Object.keys(parts).length === 0) throw new Error('Missing projection part: body or turret');
  for (const [name, value] of Object.entries(parts)) {
    if (name !== 'body' && name !== 'turret') throw new Error(`Unknown projection part: ${name}`);
    const part = record(value, `projection ${name}`);
    if (!projectionPath(part.colour) || !projectionPath(part.paint)) throw new Error('Invalid projection atlas path');
    if (!tuple(part.size, 2) || !part.size.every((n) => Number.isInteger(n) && n > 0) || part.size[0]! > 4096)
      throw new Error('Invalid projection atlas size');
    if (part.variants !== undefined) {
      const variants = record(part.variants, `projection ${name} variants`);
      for (const [variant, file] of Object.entries(variants))
        if (!projectionVariantName(variant) || !projectionPath(file)) throw new Error('Invalid projection variant');
    }
    if (part.variantPaint !== undefined) {
      const variantPaint = record(part.variantPaint, `projection ${name} variant paint`);
      for (const [variant, file] of Object.entries(variantPaint))
        if (!projectionVariantName(variant) || !projectionPath(file))
          throw new Error('Invalid projection variant paint');
    }
    if (part.variantShadows !== undefined) {
      const variantShadows = record(part.variantShadows, `projection ${name} variant shadows`);
      for (const [variant, layers] of Object.entries(variantShadows))
        if (
          !projectionVariantName(variant) ||
          !Array.isArray(layers) ||
          layers.length !== 8 ||
          !layers.every(projectionPath)
        )
          throw new Error('Invalid projection variant shadow layers');
    }
    if (part.emission !== undefined) {
      const emission = record(part.emission, `projection ${name} emission`);
      if (
        !projectionPath(emission.mask) ||
        (emission.format !== undefined && emission.format !== 'r8-linear') ||
        (emission.channel !== undefined && emission.channel !== 'r') ||
        !tuple(emission.tint, 3) ||
        emission.tint.some((c) => c < 0 || c > 8) ||
        !Array.isArray(emission.levels) ||
        emission.levels.length < 1 ||
        emission.levels.length > 18 ||
        !emission.levels.every((level) => finite(level) && level >= 0 && level <= 4) ||
        emission.driver !== 'charge-turret-index'
      )
        throw new Error('Invalid projection emission');
    }
    if (part.shadow !== undefined) {
      const shadow = record(part.shadow, 'projection shadow');
      if (!Array.isArray(shadow.layers) || shadow.layers.length !== 8 || !shadow.layers.every(projectionPath))
        throw new Error('Invalid projection shadow layers');
    }
    if (!Array.isArray(part.frames) || part.frames.length !== m.frames) throw new Error('Incomplete projection frames');
    const ks = new Set<number>();
    part.frames.forEach((value, i) => {
      const frame = record(value, 'projection frame');
      if (!Number.isInteger(frame.k) || (frame.k as number) < 0 || ks.has(frame.k as number))
        throw new Error('Invalid or duplicate bake frame');
      ks.add(frame.k as number);
      if (frame.facing !== i * (m.facingStep as number))
        throw new Error('Projection facings must be uniformly spaced from zero');
      if (!tuple(frame.pivot, 2) || !tuple(frame.rect, 4)) throw new Error('Invalid projection pivot/rect');
      const [x, y, w, h] = frame.rect as [number, number, number, number];
      if (
        !frame.rect.every(Number.isInteger) ||
        x < 0 ||
        y < 0 ||
        w <= 0 ||
        h <= 0 ||
        x + w > (part.size as number[])[0]! ||
        y + h > (part.size as number[])[1]!
      )
        throw new Error('Projection rect outside atlas');
    });
  }
  if (!Array.isArray(m.registration)) throw new Error('Missing projection registration');
  for (const value of m.registration) {
    const r = record(value, 'projection registration');
    if (
      !(r.part === 'body' || r.part === 'turret') ||
      !parts[r.part] ||
      !Number.isInteger(r.k) ||
      !finite(r.iou) ||
      r.iou < 0 ||
      r.iou > 1 ||
      !finite(r.scale) ||
      r.scale < 0.94 ||
      r.scale > 1.06 ||
      !finite(r.dx) ||
      Math.abs(r.dx) > 16 ||
      !finite(r.dy) ||
      Math.abs(r.dy) > 16
    )
      throw new Error('Invalid projection registration');
  }
  if (m.exposure !== undefined && (!finite(m.exposure) || m.exposure < 1 || m.exposure > 4))
    throw new Error('Invalid projection page exposure');
  if (m.shading !== undefined && m.shading !== 'baked') throw new Error('Invalid projection page shading');
  if (m.cutout !== undefined && (!finite(m.cutout) || m.cutout <= 0 || m.cutout > 1))
    throw new Error('Invalid projection page cutout');
  if (m.contactAO !== undefined) parseVoxelContactAO(m.contactAO);
  if (m.smooth === undefined) return m as unknown as VoxelProjectionManifest;
  const { smooth, ...manifest } = m;
  const override = parseSmoothVoxelOverride(smooth);
  return { ...manifest, ...(override ? { smooth: override } : {}) } as unknown as VoxelProjectionManifest;
}

/** Shared policy for static worlds, live instances and their main-thread/Worker geometry builds. */
export function projectionSmoothVoxelOptions(
  session: Partial<SmoothVoxelOptions>,
  manifest?: VoxelProjectionManifest,
): Readonly<SmoothVoxelOptions> {
  return smoothVoxelOptions({ ...session, ...manifest?.smooth });
}

export function parseVoxelProjectionIndex(value: unknown): Record<string, string> {
  const index = record(value, 'projection index');
  if (index.version !== 1) throw new Error('Invalid projection index version');
  const types = record(index.types, 'projection index types');
  for (const file of Object.values(types))
    if (!projectionPath(file)) throw new Error('Invalid projection manifest path');
  return types as Record<string, string>;
}

export function wrapFacing(facing: number): number {
  return ((facing % 256) + 256) % 256;
}

/** `untilt` (column-major 3x3, see voxelArticulation.ts) applied to the matrix's rotated offset; absent = level. */
function untilted(untilt: ArrayLike<number> | undefined, x: number, y: number, z: number): Point3 {
  if (!untilt) return [x, y, z];
  return [
    untilt[0]! * x + untilt[3]! * y + untilt[6]! * z,
    untilt[1]! * x + untilt[4]! * y + untilt[7]! * z,
    untilt[2]! * x + untilt[5]! * y + untilt[8]! * z,
  ];
}

/**
 * Column-major world matrix, matching three.js and including parent yaw and scale. `untilt` is the inverse of the
 * body tilt applied after the yaw (ramp or ground): with it the facing is the level body's, whatever the slope.
 */
export function facingFromMatrix(matrix: ArrayLike<number>, untilt?: ArrayLike<number>): number {
  const axis = untilted(untilt, matrix[0]!, matrix[1]!, matrix[2]!);
  const theta = Math.atan2(-axis[2], axis[0]);
  return wrapFacing(((Math.PI / 2 - theta) * 256) / (2 * Math.PI));
}

export function projectionFramePair(facing: number, frames: number, blend = 1): { k0: number; k1: number; w: number } {
  const f = wrapFacing(facing) / (256 / frames);
  const k0 = Math.floor(f) % frames;
  const fraction = f - Math.floor(f);
  const crossfade = Math.max(0, Math.min(1, blend));
  return { k0, k1: (k0 + 1) % frames, w: (fraction < 0.5 ? 0 : 1) * (1 - crossfade) + fraction * crossfade };
}

export function projectVoxelPoint(
  local: Point3,
  matrix: ArrayLike<number>,
  frame: Pick<ProjectionFrame, 'pivot' | 'facing'>,
  jacobian: ProjectionJacobian,
  untilt?: ArrayLike<number>,
): Point2 {
  const axis = untilted(untilt, matrix[0]!, matrix[1]!, matrix[2]!);
  const theta = Math.atan2(-axis[2], axis[0]);
  const delta = Math.PI / 2 - (2 * Math.PI * frame.facing) / 256 - theta;
  const [x, y, z] = untilted(
    untilt,
    matrix[0]! * local[0] + matrix[4]! * local[1] + matrix[8]! * local[2],
    matrix[1]! * local[0] + matrix[5]! * local[1] + matrix[9]! * local[2],
    matrix[2]! * local[0] + matrix[6]! * local[1] + matrix[10]! * local[2],
  );
  const c = Math.cos(delta),
    s = Math.sin(delta);
  const d: Point3 = [c * x + s * z, y, -s * x + c * z];
  return [
    frame.pivot[0] + jacobian[0].reduce((sum, j, i) => sum + j * d[i]!, 0),
    frame.pivot[1] + jacobian[1].reduce((sum, j, i) => sum + j * d[i]!, 0),
  ];
}

/** CPU twin of the positive local-joint yaw selection, independent of the body facing. */
export function projectionYawPair(yaw: number): { k0: number; k1: number; w: number } {
  return projectionFramePair((yaw * 256) / (2 * Math.PI), 8);
}
