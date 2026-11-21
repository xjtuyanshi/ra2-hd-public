import type { VoxelSection } from '../../../ra2-assets/src/manifest';
import { sectionNormalsMode } from '../../../ra2-assets/src/voxelNormals';
import { lookupNormal, normalTableFor } from '../../../ra2-formats/src/vxl/vxlNormals';
import { MeshoptSimplifier } from 'meshoptimizer';
import { VOXEL_TO_WORLD } from './voxelScale';

export interface SmoothVoxelOptions {
  supersample: number;
  shape: 'occupancy' | 'imls';
  smoothSigma: number;
  imlsRadius: number;
  bandIn: number;
  bandOut: number;
  storedNormals: number;
  aoRays: number;
  aoLength: number;
  groundOcclusion: boolean;
  shadeRadius: number;
  shadeThreshold: number;
  shadeRamp: number;
  /**
   * Level of detail: greatest surface deviation of the simplified mesh in frame pixels; 0 keeps every lattice
   * triangle. The HD view draws one frame pixel over at most three device pixels (the Classic view, VIEW_SCALES in
   * src/ui/pages/game/vmPageResolution.ts). See simplifySmoothMesh.
   */
  lodError: number;
}

/**
 * `supersample` is the lattice's samples per voxel edge: the mesh has supersample^2 quads per exposed voxel face.
 * A voxel is 1.4 to 2 device pixels at the engine's size on a 2x display, so 2 already gives quads of a pixel or
 * less; 3 gave four to nine triangles per pixel, which cost 2.25 times the vertices, memory (52 bytes each; 642 MB
 * for the 37 part meshes of one battle scene) and build time, and under 4x MSAA shaded every unit pixel up to four
 * times. Measured on the same battle frame (3120x2096, a hundred vehicles in view): 3 -> 2 takes 9 ms off a 36 ms
 * scene pass and a third off the depth capture, with unit pixels differing only along silhouettes (mean absolute
 * difference 0.13 of 255 over the frame). Review captures at higher zoom can ask for more (`vsmooth=supersample:3`).
 */
/** 0.25 device pixels in the Classic view (three device pixels per frame pixel); see the README. */
const LOD_ERROR_DEFAULT = 0.25 / 3;

export const DEFAULT_SMOOTH_VOXEL: Readonly<SmoothVoxelOptions> = Object.freeze({
  supersample: 2,
  shape: 'occupancy',
  smoothSigma: 0.55,
  imlsRadius: 1.1,
  bandIn: 0.3,
  bandOut: 0.3,
  storedNormals: 0.35,
  aoRays: 48,
  aoLength: 10,
  groundOcclusion: true,
  shadeRadius: 1.5,
  shadeThreshold: 3,
  shadeRamp: 16,
  lodError: LOD_ERROR_DEFAULT,
});

/** GPU-independent output. Each quad owns four vertices with constant pindex and smoothly varying pshade. */
export interface SmoothMeshData {
  position: Float32Array;
  normal: Float32Array;
  pindex: Float32Array;
  pshade: Float32Array;
  occlusion: Float32Array;
  curvature: Float32Array;
  vpos: Float32Array;
  indices: Uint16Array | Uint32Array;
}

/**
 * The same mesh with bit-identical vertices stored once. buildSmoothSection writes four vertices per quad (its
 * palette index cannot interpolate), so a corner shared by quads of the same palette voxel is written up to four times
 * with equal values. Indexing one copy changes no triangle, no triangle order and no interpolated value, so the GPU
 * draws the same picture; it runs the vertex shader up to four times less often and uploads less.
 * Equality is exact over every attribute (Float32 bit patterns), never a tolerance.
 */
export function weldSmoothMesh(mesh: SmoothMeshData): SmoothMeshData {
  const count = mesh.pindex.length;
  const names = ['position', 'normal', 'vpos', 'pindex', 'pshade', 'occlusion', 'curvature'] as const;
  const sizes = [3, 3, 3, 1, 1, 1, 1];
  const bits = names.map((name) => new Uint32Array(mesh[name].buffer, mesh[name].byteOffset, mesh[name].length));
  const same = (a: number, b: number): boolean => {
    for (let k = 0; k < bits.length; k++) {
      const size = sizes[k]!;
      const view = bits[k]!;
      for (let c = 0; c < size; c++) if (view[a * size + c] !== view[b * size + c]) return false;
    }
    return true;
  };
  const first = new Map<number, number[]>();
  const remap = new Uint32Array(count);
  const kept: number[] = [];
  for (let v = 0; v < count; v++) {
    let h = 2166136261;
    for (let k = 0; k < bits.length; k++) {
      const size = sizes[k]!;
      for (let c = 0; c < size; c++) h = Math.imul(h ^ bits[k]![v * size + c]!, 16777619);
    }
    const bucket = first.get(h);
    const match = bucket?.find((u) => same(kept[u]!, v));
    if (match !== undefined) {
      remap[v] = match;
      continue;
    }
    remap[v] = kept.length;
    if (bucket) bucket.push(kept.length);
    else first.set(h, [kept.length]);
    kept.push(v);
  }
  const out = {} as SmoothMeshData;
  names.forEach((name, k) => {
    const size = sizes[k]!;
    const source = mesh[name];
    const data = new Float32Array(kept.length * size);
    kept.forEach((v, i) => {
      for (let c = 0; c < size; c++) data[i * size + c] = source[v * size + c]!;
    });
    out[name] = data;
  });
  const indices = kept.length > 65535 ? new Uint32Array(mesh.indices.length) : new Uint16Array(mesh.indices.length);
  for (let i = 0; i < indices.length; i++) indices[i] = remap[mesh.indices[i]!]!;
  out.indices = indices;
  return out;
}

/** Resolves once the mesh simplifier can run (it instantiates WebAssembly); simplifySmoothMesh needs it. */
export const smoothSimplifierReady: Promise<void> = MeshoptSimplifier.ready;
let simplifierReady = false;
void smoothSimplifierReady.then(
  () => (simplifierReady = true),
  () => undefined,
);

/** Whether simplifySmoothMesh can run synchronously now. */
export function smoothSimplifierAvailable(): boolean {
  return simplifierReady;
}

/**
 * Attribute weights for the simplifier, in world units of error per unit of attribute change (normal xyz, palette
 * shade 0..255, occlusion 0..1, curvature -4..4). A normal turned by 0.05 or a shade two palette steps off costs about
 * as much as moving the surface by one LOD error at the default bound, so flat and evenly shaded areas merge while
 * shading detail keeps its vertices.
 */
const LOD_ATTRIBUTE_WEIGHTS = [0.05, 0.05, 0.05, 0.0015, 0.1, 0.02];

/**
 * Level of detail of a welded smooth mesh: edge collapses (meshoptimizer's quadric simplifier) while the surface
 * moves at most `error` world units. Silhouette, the projected page coordinates (they come from the surface
 * position) and the shading attributes stay within that bound. Kept exactly:
 * - every vertex that remains is an original vertex with all its attribute values (no new values are made);
 * - palette seams: vertices with equal positions but other attributes are collapsed only along their seam;
 * - the six vertices with the least and greatest x, y and z, so the bounding box (it fixes the native card's bottom,
 *   extent and depth push, see voxelNativeDepth.ts) is bit-identical;
 * - tips: vertices whose angle defect (2 pi minus the corner angles around the position) is at least
 *   LOD_TIP_DEFECT. The quadric error measures distance to the planes around a vertex, which underestimates how far
 *   a thin spike (an antenna, a wing tip, a barrel end) shortens when its tip collapses: without this lock the
 *   silhouette probe saw up to 2.5 device pixels of change on four models at a 0.25 pixel bound;
 * - triangle winding.
 * Remaining vertices are kept in their original order and the result is deterministic for the same input.
 */
export function simplifySmoothMesh(mesh: SmoothMeshData, error: number): SmoothMeshData {
  const count = mesh.pindex.length;
  if (!(error > 0) || mesh.indices.length === 0) return mesh;
  const attributes = new Float32Array(count * 6);
  for (let v = 0; v < count; v++) {
    attributes[v * 6] = mesh.normal[v * 3]!;
    attributes[v * 6 + 1] = mesh.normal[v * 3 + 1]!;
    attributes[v * 6 + 2] = mesh.normal[v * 3 + 2]!;
    attributes[v * 6 + 3] = mesh.pshade[v]!;
    attributes[v * 6 + 4] = mesh.occlusion[v]!;
    attributes[v * 6 + 5] = mesh.curvature[v]!;
  }
  const lock = new Uint8Array(count);
  for (let axis = 0; axis < 3; axis++) {
    let low = 0;
    let high = 0;
    for (let v = 1; v < count; v++) {
      if (mesh.position[v * 3 + axis]! < mesh.position[low * 3 + axis]!) low = v;
      if (mesh.position[v * 3 + axis]! > mesh.position[high * 3 + axis]!) high = v;
    }
    lock[low] = lock[high] = 1;
  }
  lockTips(mesh, lock);
  const [simplified] = MeshoptSimplifier.simplifyWithAttributes(
    Uint32Array.from(mesh.indices),
    mesh.position,
    3,
    attributes,
    6,
    LOD_ATTRIBUTE_WEIGHTS,
    lock,
    0,
    error,
    ['ErrorAbsolute', 'LockBorder'],
  );
  const remap = new Int32Array(count).fill(-1);
  for (let i = 0; i < simplified.length; i++) remap[simplified[i]!] = 0;
  let kept = 0;
  for (let v = 0; v < count; v++) if (remap[v] === 0) remap[v] = kept++;
  const out = {} as SmoothMeshData;
  for (const [name, size] of [
    ['position', 3],
    ['normal', 3],
    ['vpos', 3],
    ['pindex', 1],
    ['pshade', 1],
    ['occlusion', 1],
    ['curvature', 1],
  ] as const) {
    const source = mesh[name];
    const data = new Float32Array(kept * size);
    for (let v = 0; v < count; v++) {
      const to = remap[v]!;
      if (to < 0) continue;
      for (let c = 0; c < size; c++) data[to * size + c] = source[v * size + c]!;
    }
    out[name] = data;
  }
  const indices = kept > 65535 ? new Uint32Array(simplified.length) : new Uint16Array(simplified.length);
  for (let i = 0; i < indices.length; i++) indices[i] = remap[simplified[i]!]!;
  out.indices = indices;
  return out;
}

/** Radians; a cube corner has pi / 2, a smooth or flat surface about 0. */
const LOD_TIP_DEFECT = 1.5;

function lockTips(mesh: SmoothMeshData, lock: Uint8Array): void {
  const count = mesh.pindex.length;
  const p = mesh.position;
  // Seams store one position several times; the defect belongs to the position, so sum over all its copies.
  const bits = new Uint32Array(p.buffer, p.byteOffset, p.length);
  const ids = new Map<string, number>();
  const id = new Int32Array(count);
  for (let v = 0; v < count; v++) {
    const key = `${bits[v * 3]},${bits[v * 3 + 1]},${bits[v * 3 + 2]}`;
    let group = ids.get(key);
    if (group === undefined) ids.set(key, (group = ids.size));
    id[v] = group;
  }
  const angle = new Float64Array(ids.size);
  const index = mesh.indices;
  for (let t = 0; t < index.length; t += 3)
    for (let c = 0; c < 3; c++) {
      const a = index[t + c]! * 3;
      const b = index[t + ((c + 1) % 3)]! * 3;
      const d = index[t + ((c + 2) % 3)]! * 3;
      const ux = p[b]! - p[a]!,
        uy = p[b + 1]! - p[a + 1]!,
        uz = p[b + 2]! - p[a + 2]!;
      const wx = p[d]! - p[a]!,
        wy = p[d + 1]! - p[a + 1]!,
        wz = p[d + 2]! - p[a + 2]!;
      const length = Math.hypot(ux, uy, uz) * Math.hypot(wx, wy, wz);
      if (length > 0) angle[id[a / 3]!] += Math.acos(Math.max(-1, Math.min(1, (ux * wx + uy * wy + uz * wz) / length)));
    }
  for (let v = 0; v < count; v++) if (Math.abs(2 * Math.PI - angle[id[v]!]!) >= LOD_TIP_DEFECT) lock[v] = 1;
}

/** World units of LOD error for these options (lodError is in frame pixels). */
export function smoothLodError(options: SmoothVoxelOptions): number {
  return options.lodError * VOXEL_TO_WORLD;
}

/**
 * The finished section mesh: lattice surface, exact weld, then the level of detail (when the simplifier is loaded;
 * every production path awaits smoothSimplifierReady first, see voxelSmoothWorker.ts and voxelSmoothGeometry.ts).
 */
export function buildSmoothSectionMesh(section: VoxelSection, options: SmoothVoxelOptions): SmoothMeshData {
  const welded = weldSmoothMesh(buildSmoothSection(section, options));
  const error = smoothLodError(smoothVoxelOptions(options));
  if (!(error > 0)) return welded;
  if (!simplifierReady) throw new Error('smooth voxel LOD: simplifier not loaded (await smoothSimplifierReady)');
  return simplifySmoothMesh(welded, error);
}

/** Validate before allocating: malformed review parameters must not silently select another geometry variant. */
export function smoothVoxelOptions(options: Partial<SmoothVoxelOptions> = {}): Readonly<SmoothVoxelOptions> {
  const result = { ...DEFAULT_SMOOTH_VOXEL, ...options };
  for (const name of [
    'supersample',
    'smoothSigma',
    'imlsRadius',
    'bandIn',
    'bandOut',
    'storedNormals',
    'aoRays',
    'aoLength',
    'shadeRadius',
    'shadeThreshold',
    'shadeRamp',
    'lodError',
  ] as const) {
    if (!Number.isFinite(result[name]) || result[name] < 0) throw new RangeError(`Invalid smooth voxel ${name}`);
  }
  if (
    !Number.isInteger(result.supersample) ||
    // An aligned lattice needs an interior sample to preserve a one-voxel cross-section.
    result.supersample < 2 ||
    result.supersample > 8 ||
    !Number.isInteger(result.aoRays) ||
    result.aoRays > 256 ||
    result.storedNormals > 1 ||
    result.imlsRadius <= 0 ||
    result.imlsRadius > 4 ||
    result.smoothSigma > 4 ||
    result.bandIn >= 0.5 ||
    result.bandOut > 1 ||
    result.aoLength > 256 ||
    result.lodError > 2 ||
    !Number.isInteger(result.shadeRamp) ||
    result.shadeRamp < 1 ||
    result.shadeRamp > 256 ||
    (result.shape !== 'imls' && result.shape !== 'occupancy') ||
    typeof result.groundOcclusion !== 'boolean'
  )
    throw new RangeError('Invalid smooth voxel options');
  return Object.freeze(result);
}

/** Untrusted partial configuration: retain valid fields without replacing omitted fields with defaults. */
export function parseSmoothVoxelOverride(value: unknown): Readonly<Partial<SmoothVoxelOptions>> | undefined {
  if (value === undefined) return undefined;
  const result: Partial<SmoothVoxelOptions> = {};
  let invalid = !value || typeof value !== 'object' || Array.isArray(value);
  if (!invalid) {
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      if (!Object.hasOwn(DEFAULT_SMOOTH_VOXEL, key)) {
        invalid = true;
        continue;
      }
      try {
        smoothVoxelOptions({ [key]: field });
        (result as Record<string, unknown>)[key] = field;
      } catch {
        invalid = true;
      }
    }
  }
  if (invalid) console.warn('[HD] invalid smooth voxel override fields ignored');
  return Object.keys(result).length ? Object.freeze(result) : undefined;
}

const BORDER = 3;
// Exactly representable in Float32: a rounded sentinel would defeat the empty-line fast path in the EDT.
const FAR = 2 ** 30;
const EDGES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7]);

/** Felzenszwalb-Huttenlocher lower envelopes of squared parabolas, separable and exact on the lattice. */
function edt(data: Float32Array, nx: number, ny: number, nz: number): void {
  const length = Math.max(nx, ny, nz);
  const input = new Float64Array(length);
  const sites = new Int32Array(length);
  const cuts = new Float64Array(length + 1);
  const line = (base: number, stride: number, n: number) => {
    let count = -1;
    for (let q = 0; q < n; q++) {
      const value = data[base + q * stride]!;
      input[q] = value;
      if (value >= FAR) continue;
      let cut = -Infinity;
      while (count >= 0) {
        const p = sites[count]!;
        cut = (value + q * q - input[p]! - p * p) / (2 * (q - p));
        if (cut > cuts[count]!) break;
        count--;
      }
      sites[++count] = q;
      cuts[count] = count === 0 ? -Infinity : cut;
      cuts[count + 1] = Infinity;
    }
    if (count < 0) return;
    let k = 0;
    for (let q = 0; q < n; q++) {
      while (cuts[k + 1]! < q) k++;
      const p = sites[k]!;
      data[base + q * stride] = (q - p) * (q - p) + input[p]!;
    }
  };
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) line(z * nx * ny + y * nx, 1, nx);
  for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) line(z * nx * ny + x, nx, ny);
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) line(y * nx + x, nx * ny, nz);
}

/** Sliding-window dilation selects only the intermediate halo required by a subsequent convolution pass. */
function blurSupport(mask: Uint8Array, n: number, stride: number, radius: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let base = 0; base < mask.length; base += stride * n) {
    for (let inner = 0; inner < stride; inner++) {
      let sum = 0;
      for (let q = 0; q <= Math.min(radius, n - 1); q++) sum += mask[base + inner + q * stride]!;
      for (let q = 0; q < n; q++) {
        out[base + inner + q * stride] = sum > 0 ? 1 : 0;
        if (q - radius >= 0) sum -= mask[base + inner + (q - radius) * stride]!;
        if (q + radius + 1 < n) sum += mask[base + inner + (q + radius + 1) * stride]!;
      }
    }
  }
  return out;
}

function gaussian(
  data: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  sigma: number,
  band: Uint8Array,
): Float32Array {
  if (sigma === 0) return data.slice();
  const radius = Math.ceil(3 * sigma);
  const kernel = new Float64Array(radius * 2 + 1);
  let total = 0;
  for (let i = -radius; i <= radius; i++) total += kernel[i + radius] = Math.exp(-0.5 * (i / sigma) ** 2);
  for (let i = 0; i < kernel.length; i++) kernel[i] /= total;
  let src = data;
  let dst = new Float32Array(data.length);
  const first = dst;
  const second = new Float32Array(data.length);
  const sizes = [nx, ny, nz];
  const strides = [1, nx, nx * ny];
  const ySupport = blurSupport(band, nz, nx * ny, radius);
  const support = [blurSupport(ySupport, ny, nx, radius), ySupport, band];
  for (let axis = 0; axis < 3; axis++) {
    const stride = strides[axis]!;
    const n = sizes[axis]!;
    for (let base = 0; base < data.length; base += stride * n) {
      for (let inner = 0; inner < stride; inner++) {
        for (let q = 0; q < n; q++) {
          if (!support[axis]![base + inner + q * stride]) continue;
          let value = 0;
          for (let j = -radius; j <= radius; j++) {
            value += src[base + inner + Math.max(0, Math.min(n - 1, q + j)) * stride]! * kernel[j + radius]!;
          }
          dst[base + inner + q * stride] = value;
        }
      }
    }
    src = dst;
    dst = dst === first ? second : first;
  }
  return src;
}

/**
 * Pure meshing entry: only data and arithmetic, no renderer, DOM, caches of model data, or GPU ownership.
 * An aligned boundary lattice makes the EDT exact for the union of cubes, including corners: a nearest point on
 * an exposed face is itself on this lattice. One boundary EDT supplies BOTH the inside and outside distances;
 * their signs come from occupancy. Binary centre-to-centre EDTs with a half-sample subtraction are not exact at
 * corners. The three-voxel empty border closes every part independently.
 */
export function buildSmoothSection(section: VoxelSection, options: SmoothVoxelOptions): SmoothMeshData {
  const o = smoothVoxelOptions(options);
  const encoded = atob(section.voxels);
  const raw = new Uint8Array(encoded.length);
  for (let i = 0; i < raw.length; i++) raw[i] = encoded.charCodeAt(i);
  const [sx, sy, sz] = section.size;
  const s = o.supersample;
  const nx = (sx + 2 * BORDER) * s + 1;
  const ny = (sy + 2 * BORDER) * s + 1;
  const nz = (sz + 2 * BORDER) * s + 1;
  const xy = nx * ny;
  const count = xy * nz;
  const gx = sx + 2;
  const gxy = gx * (sy + 2);
  const cells = new Int32Array(gxy * (sz + 2));
  const filled = (x: number, y: number, z: number): number =>
    x >= 0 && x < sx && y >= 0 && y < sy && z >= 0 && z < sz ? cells[x + 1 + gx * (y + 1) + gxy * (z + 1)]! : 0;
  for (let i = 0; i < raw.length; i += 5) cells[raw[i]! + 1 + gx * (raw[i + 1]! + 1) + gxy * (raw[i + 2]! + 1)] = i + 1;
  const distance = new Float32Array(count).fill(FAR);
  const inside = new Uint8Array(count);
  const exposed = new Uint8Array(raw.length / 5);
  const faceOffsets = [1, -1, gx, -gx, gxy, -gxy];
  const strides = [1, nx, xy];
  for (let i = 0; i < raw.length; i += 5) {
    const x = raw[i]!;
    const y = raw[i + 1]!;
    const z = raw[i + 2]!;
    const base = (x + BORDER) * s + (y + BORDER) * s * nx + (z + BORDER) * s * xy;
    const k = x + 1 + gx * (y + 1) + gxy * (z + 1);
    for (let dz = 0; dz < s; dz++)
      for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) inside[base + dx + dy * nx + dz * xy] = 1;
    for (let face = 0; face < 6; face++) {
      if (cells[k + faceOffsets[face]!]) continue;
      exposed[i / 5] = 1;
      const axis = face >> 1;
      const start = base + (face % 2 === 0 ? s * strides[axis]! : 0);
      const u = strides[(axis + 1) % 3]!;
      const v = strides[(axis + 2) % 3]!;
      for (let b = 0; b <= s; b++) for (let a = 0; a <= s; a++) distance[start + a * u + b * v] = 0;
    }
  }
  edt(distance, nx, ny, nz);
  const band = Math.max(o.bandIn, o.bandOut) + 1.5 / s;
  const active = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    distance[i] = (Math.sqrt(distance[i]!) / s) * (inside[i] ? -1 : 1);
    active[i] = Math.abs(distance[i]!) < band ? 1 : 0;
  }
  const table = normalTableFor(sectionNormalsMode(section, raw));
  let field: Float32Array;
  if (o.shape === 'occupancy') field = gaussian(distance, nx, ny, nz, o.smoothSigma * s, active);
  else {
    // IMLS uses artist normals to recover intended planes rather than smoothing the voxel stair steps alone.
    // Splat precomputed normal-specific kernels: equivalent to querying a spatial hash within 3h, but no exp(),
    // neighbour allocations, or repeated normal lookups in the per-sample loop. Only the surface band accumulates.
    field = new Float32Array(count);
    const weight = new Float32Array(count);
    const kernels = new Map<
      number,
      { offsets: Int32Array; weight: Float32Array; value: Float32Array; xyz: Int16Array }
    >();
    for (let i = 0; i < raw.length; i += 5) {
      if (!exposed[i / 5]) continue;
      const normalIndex = raw[i + 4]!;
      let kernel = kernels.get(normalIndex);
      if (!kernel) {
        const n = lookupNormal(table, normalIndex);
        const q = n.map((c) => 0.5 + 0.5 * c);
        const radius = 3 * o.imlsRadius;
        const offsets: number[] = [];
        const weights: number[] = [];
        const values: number[] = [];
        const coords: number[] = [];
        for (let z = Math.ceil((q[2]! - radius) * s); z <= Math.floor((q[2]! + radius) * s); z++) {
          for (let y = Math.ceil((q[1]! - radius) * s); y <= Math.floor((q[1]! + radius) * s); y++) {
            for (let x = Math.ceil((q[0]! - radius) * s); x <= Math.floor((q[0]! + radius) * s); x++) {
              const dx = x / s - q[0]!;
              const dy = y / s - q[1]!;
              const dz = z / s - q[2]!;
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 > radius * radius) continue;
              const w = Math.exp(-d2 / (o.imlsRadius * o.imlsRadius));
              offsets.push(x + y * nx + z * xy);
              coords.push(x, y, z);
              weights.push(w);
              values.push(w * (n[0] * dx + n[1] * dy + n[2] * dz));
            }
          }
        }
        kernel = {
          offsets: Int32Array.from(offsets),
          weight: Float32Array.from(weights),
          value: Float32Array.from(values),
          xyz: Int16Array.from(coords),
        };
        kernels.set(normalIndex, kernel);
      }
      const bx = (raw[i]! + BORDER) * s;
      const by = (raw[i + 1]! + BORDER) * s;
      const bz = (raw[i + 2]! + BORDER) * s;
      const base = bx + by * nx + bz * xy;
      const reach = Math.ceil((3 * o.imlsRadius + 1) * s);
      const safe = bx >= reach && by >= reach && bz >= reach && bx + reach < nx && by + reach < ny && bz + reach < nz;
      for (let j = 0; j < kernel.offsets.length; j++) {
        const k = base + kernel.offsets[j]!;
        if (!active[k]) continue;
        // Wide review radii may reach past the fixed border: prevent row wrapping in the flattened grid.
        if (!safe) {
          const x = bx + kernel.xyz[j * 3]!;
          const y = by + kernel.xyz[j * 3 + 1]!;
          const z = bz + kernel.xyz[j * 3 + 2]!;
          if (x < 0 || x >= nx || y < 0 || y >= ny || z < 0 || z >= nz) continue;
        }
        field[k] += kernel.value[j]!;
        weight[k] += kernel.weight[j]!;
      }
    }
    for (let i = 0; i < count; i++) field[i] = weight[i]! > 1e-8 ? field[i]! / weight[i]! : distance[i]!;
  }
  // The band constrains displacement, not merely smoothing strength: even one-voxel rods retain a negative core.
  for (let i = 0; i < count; i++)
    field[i] = active[i]
      ? Math.min(Math.max(field[i]!, distance[i]! - o.bandOut), distance[i]! + o.bandIn)
      : distance[i]!;

  const corner = new Int32Array([0, 1, nx, nx + 1, xy, xy + 1, xy + nx, xy + nx + 1]);
  const vertexAt = new Int32Array(count).fill(-1);
  // An upper bound is cheap compared with growing JS arrays; compact only after the surface walk.
  let capacity = 0;
  for (let i = 0; i < count; i++) if (active[i]) capacity++;
  const vp = new Float32Array(capacity * 3);
  const netCells = new Int32Array(capacity);
  let vertices = 0;
  for (let z = 0; z < nz - 1; z++)
    for (let y = 0; y < ny - 1; y++)
      for (let x = 0; x < nx - 1; x++) {
        const k = x + y * nx + z * xy;
        let mask = 0;
        for (let c = 0; c < 8; c++) if (field[k + corner[c]!]! < 0) mask |= 1 << c;
        if (!mask || mask === 255) continue;
        let ax = 0;
        let ay = 0;
        let az = 0;
        let crossings = 0;
        for (let e = 0; e < EDGES.length; e += 2) {
          const a = EDGES[e]!;
          const b = EDGES[e + 1]!;
          if (((mask >> a) & 1) === ((mask >> b) & 1)) continue;
          const fa = field[k + corner[a]!]!;
          const fb = field[k + corner[b]!]!;
          const t = fa / (fa - fb);
          ax += (a & 1) + ((b & 1) - (a & 1)) * t;
          ay += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t;
          az += (a >> 2) + ((b >> 2) - (a >> 2)) * t;
          crossings++;
        }
        vertexAt[k] = vertices;
        netCells[vertices] = k;
        vp[vertices * 3] = (x + ax / crossings) / s - BORDER;
        vp[vertices * 3 + 1] = (y + ay / crossings) / s - BORDER;
        vp[vertices * 3 + 2] = (z + az / crossings) / s - BORDER;
        vertices++;
      }
  const sample = (x: number, y: number, z: number): number => {
    const fx = Math.max(0, Math.min(nx - 1.000001, (x + BORDER) * s));
    const fy = Math.max(0, Math.min(ny - 1.000001, (y + BORDER) * s));
    const fz = Math.max(0, Math.min(nz - 1.000001, (z + BORDER) * s));
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const ty = fy - iy;
    const tz = fz - iz;
    const k = ix + iy * nx + iz * xy;
    const a = field[k]! * (1 - tx) + field[k + 1]! * tx;
    const b = field[k + nx]! * (1 - tx) + field[k + nx + 1]! * tx;
    const c = field[k + xy]! * (1 - tx) + field[k + xy + 1]! * tx;
    const d = field[k + xy + nx]! * (1 - tx) + field[k + xy + nx + 1]! * tx;
    return (a * (1 - ty) + b * ty) * (1 - tz) + (c * (1 - ty) + d * ty) * tz;
  };
  const nearest = (x: number, y: number, z: number): number => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    let best = -1;
    let bestD = Infinity;
    for (let dz = -1; dz <= 1; dz++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const j = filled(ix + dx, iy + dy, iz + dz) - 1;
          if (j < 0) continue;
          const a = ix + dx + 0.5 - x;
          const b = iy + dy + 0.5 - y;
          const c = iz + dz + 0.5 - z;
          const d = a * a + b * b + c * c;
          if (d < bestD) {
            bestD = d;
            best = j;
          }
        }
    return best;
  };
  const shadeRadius2 = o.shadeRadius * o.shadeRadius;
  const shade = (x: number, y: number, z: number, own: number, index: number): number => {
    if (!o.shadeRadius || o.shadeThreshold < 1 || o.shadeRamp === 1) return index;
    const rampStart = Math.floor(index / o.shadeRamp) * o.shadeRamp;
    const rampEnd = Math.min(255, rampStart + o.shadeRamp - 1);
    const low = Math.max(rampStart, index - o.shadeThreshold);
    const high = Math.min(rampEnd, index + o.shadeThreshold);
    // The owning voxel anchors every output vertex at unit weight, even outside the search radius.
    let sum = index;
    let weight = 1;
    const x0 = Math.max(0, Math.ceil(x - o.shadeRadius - 0.5));
    const x1 = Math.min(sx - 1, Math.floor(x + o.shadeRadius - 0.5));
    const y0 = Math.max(0, Math.ceil(y - o.shadeRadius - 0.5));
    const y1 = Math.min(sy - 1, Math.floor(y + o.shadeRadius - 0.5));
    const z0 = Math.max(0, Math.ceil(z - o.shadeRadius - 0.5));
    const z1 = Math.min(sz - 1, Math.floor(z + o.shadeRadius - 0.5));
    // Reuse the occupancy grid: the query visits only nearby exposed voxel centres, never the whole section.
    for (let iz = z0; iz <= z1; iz++) {
      const dz2 = (iz + 0.5 - z) ** 2;
      for (let iy = y0; iy <= y1; iy++) {
        const dyz2 = (iy + 0.5 - y) ** 2 + dz2;
        if (dyz2 > shadeRadius2) continue;
        const base = 1 + gx * (iy + 1) + gxy * (iz + 1);
        for (let ix = x0; ix <= x1; ix++) {
          const j = cells[base + ix]! - 1;
          if (j < 0 || j === own || !exposed[j / 5]) continue;
          const neighbour = raw[j + 3]!;
          if (neighbour < low || neighbour > high) continue;
          const d2 = (ix + 0.5 - x) ** 2 + dyz2;
          if (d2 > shadeRadius2) continue;
          const w = d2 === 0 ? 1 : Math.exp((-2 * d2) / shadeRadius2);
          sum += neighbour * w;
          weight += w;
        }
      }
    }
    return Math.max(rampStart, Math.min(rampEnd, sum / weight));
  };
  const modelP = new Float32Array(vertices * 3);
  const modelN = new Float32Array(vertices * 3);
  const ao = new Float32Array(vertices);
  const curvature = new Float32Array(vertices);
  const m = section.transform;
  const stepX = (section.maxBounds[0] - section.minBounds[0]) / Math.max(1, sx);
  const stepY = (section.maxBounds[1] - section.minBounds[1]) / Math.max(1, sy);
  const stepZ = (section.maxBounds[2] - section.minBounds[2]) / Math.max(1, sz);
  const groundX = m[8]! * stepX;
  const groundY = m[9]! * stepY;
  const groundZ = m[10]! * stepZ;
  const groundOffset =
    m[8]! * section.minBounds[0] + m[9]! * section.minBounds[1] + m[10]! * section.minBounds[2] + m[11]!;
  const rays = new Float32Array(o.aoRays * 3);
  for (let r = 0; r < o.aoRays; r++) {
    const u = (r + 0.5) / o.aoRays;
    const phi = r * Math.PI * (3 - Math.sqrt(5));
    rays[r * 3] = Math.sqrt(u) * Math.cos(phi);
    rays[r * 3 + 1] = Math.sqrt(u) * Math.sin(phi);
    rays[r * 3 + 2] = Math.sqrt(1 - u);
  }
  for (let v = 0; v < vertices; v++) {
    const p = v * 3;
    const x = vp[p]!;
    const y = vp[p + 1]!;
    const z = vp[p + 2]!;
    const e = 1 / s;
    const xp = sample(x + e, y, z);
    const xm = sample(x - e, y, z);
    const yp = sample(x, y + e, z);
    const ym = sample(x, y - e, z);
    const zp = sample(x, y, z + e);
    const zm = sample(x, y, z - e);
    let a = xp - xm;
    let b = yp - ym;
    let c = zp - zm;
    let len = Math.hypot(a, b, c) || 1;
    a /= len;
    b /= len;
    c /= len;
    const j = nearest(x, y, z);
    const stored = lookupNormal(table, j < 0 ? 0 : raw[j + 4]!);
    a = a * (1 - o.storedNormals) + stored[0] * o.storedNormals;
    b = b * (1 - o.storedNormals) + stored[1] * o.storedNormals;
    c = c * (1 - o.storedNormals) + stored[2] * o.storedNormals;
    len = Math.hypot(a, b, c);
    // Opposing field/artist normals can cancel at an exact 0.5 blend. Keep a unit fallback in that singular case.
    if (len < 1e-10) {
      a = stored[0];
      b = stored[1];
      c = stored[2];
      len = Math.hypot(a, b, c) || 1;
    }
    a /= len;
    b /= len;
    c /= len;
    curvature[v] = Math.max(-4, Math.min(4, (xp + xm + yp + ym + zp + zm - 6 * sample(x, y, z)) * s * s));
    const bx = section.minBounds[0] + x * stepX;
    const by = section.minBounds[1] + y * stepY;
    const bz = section.minBounds[2] + z * stepZ;
    modelP[p] = (m[0]! * bx + m[1]! * by + m[2]! * bz + m[3]!) * VOXEL_TO_WORLD;
    modelP[p + 1] = (m[8]! * bx + m[9]! * by + m[10]! * bz + m[11]!) * VOXEL_TO_WORLD;
    modelP[p + 2] = -(m[4]! * bx + m[5]! * by + m[6]! * bz + m[7]!) * VOXEL_TO_WORLD;
    const rx = m[0]! * a + m[1]! * b + m[2]! * c;
    const ry = m[4]! * a + m[5]! * b + m[6]! * c;
    const rz = m[8]! * a + m[9]! * b + m[10]! * c;
    len = Math.hypot(rx, ry, rz) || 1;
    modelN[p] = rx / len;
    modelN[p + 1] = rz / len;
    modelN[p + 2] = -ry / len;
    // Cosine-distributed deterministic rays. A hit at t contributes sqrt(1-t/length); distant occluders fade out.
    // Trace once per net vertex, before duplicating quads. Ground tests use the transformed model height, never
    // section z: translated/rotated turrets and barrels must not acquire a fictitious ground at their local origin.
    if (!o.aoRays || !o.aoLength) continue;
    ao[v] = ambientOcclusion(
      x,
      y,
      z,
      a,
      b,
      c,
      rays,
      o.aoLength,
      o.groundOcclusion,
      cells,
      gx,
      gxy,
      sx,
      sy,
      sz,
      groundX,
      groundY,
      groundZ,
      groundOffset,
    );
  }
  // The four cells around an X/Y/Z edge in positive-axis winding.
  const rings = [
    [0, -nx, -nx - xy, -xy],
    [0, -xy, -xy - 1, -1],
    [0, -1, -1 - nx, -nx],
  ];
  let quads = 0;
  for (let v = 0; v < vertices; v++) {
    const k = netCells[v]!;
    for (let axis = 0; axis < 3; axis++) if (field[k]! < 0 !== field[k + strides[axis]!]! < 0) quads++;
  }
  const out: SmoothMeshData = {
    position: new Float32Array(quads * 12),
    normal: new Float32Array(quads * 12),
    pindex: new Float32Array(quads * 4),
    pshade: new Float32Array(quads * 4),
    occlusion: new Float32Array(quads * 4),
    curvature: new Float32Array(quads * 4),
    vpos: new Float32Array(quads * 12),
    indices: quads * 4 > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6),
  };
  let quad = 0;
  const ids = new Int32Array(4);
  for (let v = 0; v < vertices; v++) {
    const k = netCells[v]!;
    for (let axis = 0; axis < 3; axis++) {
      if (field[k]! < 0 === field[k + strides[axis]!]! < 0) continue;
      const ring = rings[axis]!;
      let cx = 0;
      let cy = 0;
      let cz = 0;
      for (let j = 0; j < 4; j++) {
        const v = vertexAt[k + ring[field[k]! < 0 ? j : (4 - j) % 4]!]!;
        ids[j] = v;
        cx += vp[v * 3]!;
        cy += vp[v * 3 + 1]!;
        cz += vp[v * 3 + 2]!;
      }
      // Material indices cannot interpolate: every quad owns four vertices, even though geometry/AO are shared.
      const a = ids[0]! * 3;
      const b = ids[1]! * 3;
      const c = ids[2]! * 3;
      const ux = vp[b]! - vp[a]!;
      const uy = vp[b + 1]! - vp[a + 1]!;
      const uz = vp[b + 2]! - vp[a + 2]!;
      const vx = vp[c]! - vp[a]!;
      const vy = vp[c + 1]! - vp[a + 1]!;
      const vz = vp[c + 2]! - vp[a + 2]!;
      let dx = uy * vz - uz * vy;
      let dy = uz * vx - ux * vz;
      let dz = ux * vy - uy * vx;
      const len = Math.hypot(dx, dy, dz) || 1;
      dx /= len;
      dy /= len;
      dz /= len;
      const pal = nearest(cx * 0.25 - dx * 0.6, cy * 0.25 - dy * 0.6, cz * 0.25 - dz * 0.6);
      for (let j = 0; j < 4; j++) {
        const v = ids[j]!;
        const dst = quad * 4 + j;
        for (let axis = 0; axis < 3; axis++) {
          out.position[dst * 3 + axis] = modelP[v * 3 + axis]!;
          out.normal[dst * 3 + axis] = modelN[v * 3 + axis]!;
          out.vpos[dst * 3 + axis] = vp[v * 3 + axis]!;
        }
        out.pindex[dst] = pal < 0 ? 0 : raw[pal + 3]!;
        out.pshade[dst] = shade(vp[v * 3]!, vp[v * 3 + 1]!, vp[v * 3 + 2]!, pal, out.pindex[dst]!);
        out.occlusion[dst] = ao[v]!;
        out.curvature[dst] = curvature[v]!;
      }
      const base = quad * 4;
      const offset = quad * 6;
      // Surface-net vertices stay in their cells, but a ring can be concave when viewed along its primal edge.
      // The fixed 0--2 diagonal then folds one triangle backwards. Choose the interior diagonal in that projection;
      // this changes no vertices, shared edges, palette ownership or attribute layout.
      const u = (axis + 1) % 3;
      const w = (axis + 2) % 3;
      const turn = (a: number, b: number, c: number): number => {
        const A = ids[a]! * 3;
        const B = ids[b]! * 3;
        const C = ids[c]! * 3;
        return (
          (vp[B + u]! - vp[A + u]!) * (vp[C + w]! - vp[A + w]!) - (vp[B + w]! - vp[A + w]!) * (vp[C + u]! - vp[A + u]!)
        );
      };
      const direction = field[k]! < 0 ? 1 : -1;
      const alternate = turn(0, 1, 2) * direction <= 0 || turn(0, 2, 3) * direction <= 0;
      out.indices[offset] = base;
      out.indices[offset + 1] = base + 1;
      out.indices[offset + 2] = base + (alternate ? 3 : 2);
      out.indices[offset + 3] = base + (alternate ? 1 : 0);
      out.indices[offset + 4] = base + 2;
      out.indices[offset + 5] = base + 3;
      quad++;
    }
  }
  return out;
}

/** Ray bounds allow the occupancy hot loop to use a single indexed load per half-voxel step. */
function ambientOcclusion(
  x: number,
  y: number,
  z: number,
  a: number,
  b: number,
  c: number,
  rays: Float32Array,
  length: number,
  ground: boolean,
  cells: Int32Array,
  gx: number,
  gxy: number,
  sx: number,
  sy: number,
  sz: number,
  groundX: number,
  groundY: number,
  groundZ: number,
  groundOffset: number,
): number {
  const ox = x + 0.6 * a;
  const oy = y + 0.6 * b;
  const oz = z + 0.6 * c;
  const h0 = groundX * ox + groundY * oy + groundZ * oz + groundOffset;
  if (ground && h0 < 0) return 1;
  if (
    ox >= 0 &&
    ox < sx &&
    oy >= 0 &&
    oy < sy &&
    oz >= 0 &&
    oz < sz &&
    cells[Math.floor(ox) + 1 + gx * (Math.floor(oy) + 1) + gxy * (Math.floor(oz) + 1)]
  )
    return 1;
  const tangentLength = Math.sqrt(a * a + b * b);
  const tx = tangentLength > 1e-6 ? -b / tangentLength : 1;
  const ty = tangentLength > 1e-6 ? a / tangentLength : 0;
  const ux = -c * ty;
  const uy = c * tx;
  const uz = a * ty - b * tx;
  let sum = 0;
  for (let r = 0; r < rays.length; r += 3) {
    const ra = rays[r]!;
    const rb = rays[r + 1]!;
    const rc = rays[r + 2]!;
    const dx = tx * ra + ux * rb + a * rc;
    const dy = ty * ra + uy * rb + b * rc;
    const dz = uz * rb + c * rc;
    const dh = groundX * dx + groundY * dy + groundZ * dz;
    let hit = length;
    if (ground && dh < 0) hit = Math.min(hit, (Math.floor((-h0 / dh) * 2) + 1) * 0.5);
    if (
      (ox < 0 && dx <= 0) ||
      (ox >= sx && dx >= 0) ||
      (oy < 0 && dy <= 0) ||
      (oy >= sy && dy >= 0) ||
      (oz < 0 && dz <= 0) ||
      (oz >= sz && dz >= 0)
    ) {
      if (hit < length) sum += Math.sqrt(1 - hit / length);
      continue;
    }
    // Slabs include all sample points inside the occupancy box, still on the same t = n/2 lattice.
    // Parallel rays outside a slab cannot hit; an infinite interval handles parallel rays inside it.
    const idx = 1 / dx;
    const idy = 1 / dy;
    const idz = 1 / dz;
    const ax = dx === 0 ? -Infinity : -ox * idx;
    const bx = dx === 0 ? Infinity : (sx - ox) * idx;
    const ay = dy === 0 ? -Infinity : -oy * idy;
    const by = dy === 0 ? Infinity : (sy - oy) * idy;
    const az = dz === 0 ? -Infinity : -oz * idz;
    const bz = dz === 0 ? Infinity : (sz - oz) * idz;
    if (!(
      (dx === 0 && (ox < 0 || ox >= sx)) ||
      (dy === 0 && (oy < 0 || oy >= sy)) ||
      (dz === 0 && (oz < 0 || oz >= sz))
    )) {
      const start = Math.max(0, Math.ceil(Math.max(Math.min(ax, bx), Math.min(ay, by), Math.min(az, bz)) * 2) / 2);
      const end = Math.min(hit, Math.max(ax, bx), Math.max(ay, by), Math.max(az, bz));
      for (let t = start; t < end; t += 0.5) {
        const ix = Math.floor(ox + dx * t);
        const iy = Math.floor(oy + dy * t);
        const iz = Math.floor(oz + dz * t);
        const k = ix + 1 + gx * (iy + 1) + gxy * (iz + 1);
        if (cells[k]) {
          hit = t;
          break;
        }
      }
    }
    if (hit < length) sum += Math.sqrt(1 - hit / length);
  }
  return rays.length ? sum / (rays.length / 3) : 0;
}
