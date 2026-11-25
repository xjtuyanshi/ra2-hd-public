import { float, max, mix, screenUV, sRGBTransferEOTF, sRGBTransferOETF, vec4 } from 'three/tsl';
import { viewportBackdrop } from '../viewportBackdrop';
import type { ShaderNode } from '../tsl';
import { withinDisplay } from './vehiclePageDisplay';
import { trackMirrorCullable } from '../mirrorCull';
import { setObjectGroundAnchor } from '../objectGroundAnchor';
import type { VoxelArticulation, VoxelSurfaceTilt } from './voxelArticulation';
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Matrix3,
  Matrix4,
  Mesh,
  MeshStandardNodeMaterial,
  Object3D,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import { lookupNormal, normalTableFor } from '../../../ra2-formats/src/index';
import type { VoxelModel, VoxelSection } from '../../../ra2-assets/src/manifest';
import { sectionNormalsMode } from '../../../ra2-assets/src/voxelNormals';
import type { AtmosphereNodes } from '../atmosphere';
import { createPainterDepth } from '../painterDepth';
import { silhouetteCode } from '../silhouette';
import { decodeBase64 } from './cache';
import { paletteNodes } from './mapLighting';
import {
  registerContactAO,
  inheritContactAO,
  SHADOW_COPIES,
  SILHOUETTE_FOOTPRINT,
  VoxelShadowBatch,
  VoxelShadowMesh,
  VoxelSoftContactMesh,
  VoxelWaterMesh,
  groundOf,
} from './voxelShadow';
import {
  setMeshEmissionBoost,
  voxelFill,
  voxelLightingFor,
  voxelMaterialFor,
  voxelProjectedMaterialFor,
  type VoxelLocalLight,
  type VoxelLookClass,
} from './vpl';
import type { VoxelProjectionAsset } from './voxelProjection';
import { CARD_CLEARANCE } from './cardDepth';
import { VOXEL_TO_WORLD } from './voxelScale';
import {
  createVoxelCardExtent,
  createVoxelNativeDepth,
  voxelBitmapBottom,
  voxelCardExtent,
  voxelNativeDepthNode,
  type VoxelCardTies,
} from './voxelNativeDepth';
import { NATIVE_UNIT_RENDER_ORDER } from './nativeDepth';
import { registerVoxelReflectionVariant } from './voxelReflectionColour';
import { bindSlots, bindSlotsBeforeRender } from '../materialSlots';
import { setMeshObjectTint, type ObjectTint } from '../objectTint';

/**
 * Original VXL units, rendered as real meshes. The engine draws voxels through a pure rotation (the default voxel
 * matrix at 0xB44318) straight into screen pixels, so one voxel is one pixel of the voxel camera: 256 / (30 * sqrt 2)
 * = 6.034 leptons, the length a cell edge of 256 leptons shrinks to 42.4 px on screen (its z factor 0.1435 is
 * cos 30° / 6.034). One world unit is one cell edge, so a voxel is 1 / PIXELS_PER_CELL_EDGE world units. Measured on
 * same-moment captures, the silhouettes then overlap the originals' at 0.91-0.97 IoU (0.66-0.73 at the earlier 8
 * leptons per voxel, which drew every vehicle a third too large and made it look lifted off the ground).
 */
export { VOXEL_TO_WORLD } from './voxelScale';
/** Engine leptons per cell edge: art offsets such as TurretOffset are given in leptons. */
const LEPTONS_PER_CELL = 256;

export interface VoxelGeometry {
  role: 'body' | 'turret' | 'barrel';
  geometry: BufferGeometry;
  /**
   * Where the turret and barrel turn, in the model's local frame (world units, +x = nose): the art's TurretOffset
   * along the body's facing. The turret geometry itself is modelled around that point.
   */
  turretOffset: number;
  /** Material for this geometry's palette (engine lighting table), when known. */
  material?: MeshStandardNodeMaterial;
}

/** Apply only complete part sets. Turret and barrel share both the projected material and the turret pivot. */
export function projectVoxelMaterials(
  parts: VoxelGeometry[],
  palette: Uint8Array | null,
  asset: VoxelProjectionAsset | null,
  nodes: AtmosphereNodes,
): boolean {
  if (!asset || parts.some((part) => !asset.parts[part.role === 'body' ? 'body' : 'turret'])) return false;
  for (const part of parts) {
    part.material = voxelProjectedMaterialFor(palette, asset.parts[part.role === 'body' ? 'body' : 'turret']!, nodes);
    registerContactAO(part.material, asset.manifest.contactAO);
    if (!part.material.depthNode) part.material.depthNode = voxelNativeDepthNode();
  }
  return true;
}

const FACES: { dir: [number, number, number]; corners: [number, number, number][] }[] = [
  {
    dir: [1, 0, 0],
    corners: [
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
      [1, 0, 1],
    ],
  },
  {
    dir: [-1, 0, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
  {
    dir: [0, 1, 0],
    corners: [
      [0, 1, 0],
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
    ],
  },
  {
    dir: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  {
    dir: [0, 0, 1],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  {
    dir: [0, 0, -1],
    corners: [
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
      [1, 0, 0],
    ],
  },
];

/** Fixed topology; section-specific pitches are applied once before walking the exposed faces. */
const FACE_CORNERS = new Uint8Array(FACES.flatMap((face) => face.corners.flat()));
const FACE_AO = FACES.flatMap((face) => {
  const axes = [0, 1, 2].filter((a) => face.dir[a] === 0);
  return face.corners.flatMap((corner) => {
    const u = [0, 0, 0];
    const w = [0, 0, 0];
    u[axes[0]!] = corner[axes[0]!] ? 1 : -1;
    w[axes[1]!] = corner[axes[1]!] ? 1 : -1;
    return [...u, ...w];
  });
});

/** The 26-neighbourhood, in the original accumulation order to preserve floating-point results. */
const NEIGHBOURS: number[] = [];
const NEIGHBOUR_DISTANCE = new Float64Array(26);
for (let dz = -1; dz <= 1; dz++) {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy && !dz) continue;
      NEIGHBOUR_DISTANCE[NEIGHBOURS.length / 3] = Math.hypot(dx, dy, dz);
      NEIGHBOURS.push(dx, dy, dz);
    }
  }
}

/**
 * Surface nets only depend on the eight occupied cells touching a corner. Precompute the 256 results, including
 * the original Float32 rounding, instead of repeating twelve edge tests and allocating a lookup closure per corner.
 */
const CORNER_OFFSETS = new Float32Array(256 * 3);
for (let mask = 0; mask < 256; mask++) {
  let n = 0;
  let ax = 0;
  let ay = 0;
  let az = 0;
  for (let a = 0; a < 2; a++) {
    for (let b = 0; b < 2; b++) {
      if (((mask >> (2 * a + 4 * b)) & 1) !== ((mask >> (1 + 2 * a + 4 * b)) & 1)) {
        ay += a - 0.5;
        az += b - 0.5;
        n++;
      }
      if (((mask >> (a + 4 * b)) & 1) !== ((mask >> (a + 2 + 4 * b)) & 1)) {
        ax += a - 0.5;
        az += b - 0.5;
        n++;
      }
      if (((mask >> (a + 2 * b)) & 1) !== ((mask >> (a + 2 * b + 4)) & 1)) {
        ax += a - 0.5;
        ay += b - 0.5;
        n++;
      }
    }
  }
  if (n) {
    CORNER_OFFSETS[mask * 3] = ax / n;
    CORNER_OFFSETS[mask * 3 + 1] = ay / n;
    CORNER_OFFSETS[mask * 3 + 2] = az / n;
  }
}

/*
 * Model-local frame used by the renderer: +x forward (the vehicle's nose), +y up, +z to the vehicle's right. Voxel
 * space is +X forward, +Y to the left, +Z up, so (X, Y, Z) maps to (x, z, -y), a proper rotation (no mirror), scaled by
 * VOXEL_TO_WORLD for positions.
 */

/**
 * Build-time shape refinement (once per model, shared by every house colour; no per-frame cost):
 * - cornerRelax: each lattice corner moves this far towards the centroid of the occupancy-edge crossings of its
 *   2x2x2 neighbourhood (surface nets), rounding the stair-stepped cubes that read as "old 3D" when one voxel covers
 *   several screen pixels. Kept at or below 0.7 so one-voxel features (antennas, barrels) survive.
 * - normalBlend: each stored normal is blended with its exposed neighbours' (weight / distance). The engine shades
 *   every voxel by its own stored normal (vpl.ts); blending calms the per-voxel mottling at HD zoom but flattens the
 *   original's highlights and creases, so it stays small.
 * - Occlusion per corner from the three outside neighbours touching it (AO_LEVELS), stored raw in the 'occlusion'
 *   attribute; the material applies it with its own strength (vpl.ts voxelOcclusion).
 * Legacy tooling may change the defaults below; worlds snapshot them before asynchronous loading starts. Geometry
 * is shared only when both the model and refinement values match.
 */
export interface VoxelShape {
  cornerRelax: number;
  normalBlend: number;
}
export const voxelShape: VoxelShape = { cornerRelax: 0.6, normalBlend: 0.15 };
const shapes = new WeakMap<AtmosphereNodes, Readonly<VoxelShape>>();

/** Capture one world's shape options; later edits to the caller's settings cannot change its model builds. */
export function setVoxelShapeFor(nodes: AtmosphereNodes, shape: Readonly<VoxelShape>): Readonly<VoxelShape> {
  const value = Object.freeze({ cornerRelax: shape.cornerRelax, normalBlend: shape.normalBlend });
  shapes.set(nodes, value);
  return value;
}

/** A renderer's immutable refinement options, lazily copied from the legacy defaults for standalone callers. */
export function voxelShapeFor(nodes: AtmosphereNodes): Readonly<VoxelShape> {
  return shapes.get(nodes) ?? setVoxelShapeFor(nodes, voxelShape);
}
const AO_LEVELS = [0.35, 0.6, 0.8, 1] as const;

interface SharedPart {
  role: VoxelGeometry['role'];
  geometry: BufferGeometry;
}
/** Palette-independent geometry per model: vertices carry palette indices, the material maps them to colours. */
const sharedParts = new WeakMap<VoxelModel, Map<string, SharedPart[]>>();

/**
 * Merge a part's sections into one geometry: exposed voxel faces only, lit by the original per-voxel normals. Each
 * vertex carries its palette index (colour, lighting table row and highlight class come from the palette's material,
 * see vpl.ts) and ambient occlusion. The geometry is built once per model and shared by every palette; each returned
 * part carries the material of `palette` (house remaps included).
 */
export function buildVoxelGeometry(
  model: VoxelModel,
  palette: Uint8Array | null,
  nodes?: AtmosphereNodes,
  shape?: Readonly<VoxelShape>,
): VoxelGeometry[] {
  const context = nodes ?? paletteNodes(palette);
  const refinement = shape ?? (context ? voxelShapeFor(context) : voxelShape);
  // String keys keep numerically equal options shared across renderer contexts; preserve signed zero as well.
  const relax = refinement.cornerRelax;
  const blend = refinement.normalBlend;
  const key = `${Object.is(relax, -0) ? '-0' : relax}:${Object.is(blend, -0) ? '-0' : blend}`;
  let variants = sharedParts.get(model);
  if (!variants) {
    variants = new Map();
    sharedParts.set(model, variants);
  }
  let parts = variants.get(key);
  if (!parts) {
    parts = model.parts.map((part) => ({ role: part.role, geometry: buildPartGeometry(part.sections, refinement) }));
    variants.set(key, parts);
  }
  const material = voxelMaterialFor(palette, context);
  const turretOffset = (model.turretOffset ?? 0) / LEPTONS_PER_CELL;
  return parts.map(({ role, geometry }) => ({ role, geometry, turretOffset, material }));
}

interface SectionGrid {
  section: VoxelSection;
  raw: Uint8Array;
  filled: Uint8Array;
  cells: Int32Array;
  faces: Uint8Array;
  faceOffsets: Int32Array;
  faceCount: number;
  px: number;
  pxy: number;
}

function sectionGrid(section: VoxelSection): SectionGrid {
  const raw = decodeBase64(section.voxels);
  const [sx, sy, sz] = section.size;
  // The two-cell empty border includes neighbours of a face's outside cell, avoiding inner-loop bounds checks.
  const px = sx + 4;
  const pxy = px * (sy + 4);
  const origin = 2 + 2 * px + 2 * pxy;
  const filled = new Uint8Array(pxy * (sz + 4));
  const cells = new Int32Array(raw.length / 5);
  const faces = new Uint8Array(cells.length);
  const faceOffsets = new Int32Array([1, -1, px, -px, pxy, -pxy]);
  for (let v = 0; v < cells.length; v++) {
    const i = v * 5;
    const k = origin + raw[i]! + px * raw[i + 1]! + pxy * raw[i + 2]!;
    cells[v] = k;
    filled[k] = 1;
  }
  let faceCount = 0;
  for (let v = 0; v < cells.length; v++) {
    const k = cells[v]!;
    let mask = 0;
    for (let f = 0; f < 6; f++) {
      if (filled[k + faceOffsets[f]!]) continue;
      mask |= 1 << f;
      faceCount++;
    }
    faces[v] = mask;
  }
  return { section, raw, filled, cells, faces, faceOffsets, faceCount, px, pxy };
}

/**
 * The lattice corners of one section, each moved towards the surface by `relax` (see VoxelShape.cornerRelax) and put
 * in the model's frame; computed on first use and shared by every face that meets there. `at` answers the corner's
 * offset in `positions` (and in `lattice`, the corner's place on the section's own lattice, when that is kept).
 */
function sectionCorners(
  { section, filled, px, pxy }: SectionGrid,
  relax: number,
  keepLattice: boolean,
): { at: (cx: number, cy: number, cz: number) => number; positions: Float32Array; lattice: Float32Array | null } {
  const [sx, sy, sz] = section.size;
  const step0 = (section.maxBounds[0] - section.minBounds[0]) / Math.max(1, sx);
  const step1 = (section.maxBounds[1] - section.minBounds[1]) / Math.max(1, sy);
  const step2 = (section.maxBounds[2] - section.minBounds[2]) / Math.max(1, sz);
  const m = section.transform;
  const cx1 = sx + 1;
  const cxy = cx1 * (sy + 1);
  const cornerDone = new Uint8Array(cxy * (sz + 1));
  // Adjacent faces share the same final position as well as the same rounded corner offset.
  const cornerPositions = new Float32Array(cornerDone.length * 3);
  const cornerLattice = keepLattice ? new Float32Array(cornerDone.length * 3) : null;
  const cornerOrigin = 1 + px + pxy;
  const cornerPosition = (cx: number, cy: number, cz: number): number => {
    const k = cx + cx1 * cy + cxy * cz;
    const p = k * 3;
    if (cornerDone[k]) return p;
    const o = cornerOrigin + cx + px * cy + pxy * cz;
    const mask =
      filled[o]! |
      (filled[o + 1]! << 1) |
      (filled[o + px]! << 2) |
      (filled[o + px + 1]! << 3) |
      (filled[o + pxy]! << 4) |
      (filled[o + pxy + 1]! << 5) |
      (filled[o + pxy + px]! << 6) |
      (filled[o + pxy + px + 1]! << 7);
    const off = mask * 3;
    const lx = cx + relax * CORNER_OFFSETS[off]!;
    const ly = cy + relax * CORNER_OFFSETS[off + 1]!;
    const lz = cz + relax * CORNER_OFFSETS[off + 2]!;
    if (cornerLattice) {
      cornerLattice[p] = lx;
      cornerLattice[p + 1] = ly;
      cornerLattice[p + 2] = lz;
    }
    const bxp = section.minBounds[0] + lx * step0;
    const byp = section.minBounds[1] + ly * step1;
    const bzp = section.minBounds[2] + lz * step2;
    const X = m[0]! * bxp + m[1]! * byp + m[2]! * bzp + m[3]!;
    const Y = m[4]! * bxp + m[5]! * byp + m[6]! * bzp + m[7]!;
    const Z = m[8]! * bxp + m[9]! * byp + m[10]! * bzp + m[11]!;
    cornerPositions[p] = X * VOXEL_TO_WORLD;
    cornerPositions[p + 1] = Z * VOXEL_TO_WORLD;
    cornerPositions[p + 2] = -Y * VOXEL_TO_WORLD;
    cornerDone[k] = 1;
    return p;
  };
  return { at: cornerPosition, positions: cornerPositions, lattice: cornerLattice };
}

/**
 * The silhouette mesh of a part: its exposed voxel faces with the corners of the stand-in mesh
 * (buildStandInPartGeometry), positions only, every lattice corner one shared vertex. One quad per voxel face, where
 * the smooth mesh has supersample^2 of them with four vertices of 52 bytes each: what draws a part's outline alone
 * (the flattened ground shadow, the waterline foam; see voxelShadow.ts registerSilhouetteGeometry) draws this.
 * Its surface lies within a fraction of a voxel of the smooth mesh's (under a device pixel at the engine's size).
 * The faces that look up come first in the index (voxelShadow.ts SILHOUETTE_FOOTPRINT). Built in a few milliseconds
 * at most (one pass over the exposed faces).
 */
export function buildOutlinePartGeometry(
  sections: readonly VoxelSection[],
  shape: Readonly<VoxelShape> = voxelShape,
): BufferGeometry {
  const grids = sections.map(sectionGrid);
  let faceCount = 0;
  for (const grid of grids) faceCount += grid.faceCount;
  // At most four corners per face; shared corners make it about one.
  const positions = new Float32Array(faceCount * 12);
  // Faces whose outside looks up the part's own up axis come first (see SILHOUETTE_FOOTPRINT).
  const upward = new Uint32Array(faceCount * 6);
  const others = new Uint32Array(faceCount * 6);
  let vertices = 0;
  let upwardCount = 0;
  let otherCount = 0;
  const quad = [0, 0, 0, 0];
  for (const grid of grids) {
    const corners = sectionCorners(grid, shape.cornerRelax, false);
    const vertexOf = new Int32Array(corners.positions.length / 3).fill(-1);
    const { raw, cells, faces } = grid;
    for (let v = 0; v < cells.length; v++) {
      const mask = faces[v]!;
      if (!mask) continue;
      const i = v * 5;
      for (let f = 0; f < 6; f++) {
        if (!(mask & (1 << f))) continue;
        for (let corner = 0; corner < 4; corner++) {
          const t = (f * 4 + corner) * 3;
          const o = corners.at(
            raw[i]! + FACE_CORNERS[t]!,
            raw[i + 1]! + FACE_CORNERS[t + 1]!,
            raw[i + 2]! + FACE_CORNERS[t + 2]!,
          );
          let id = vertexOf[o / 3]!;
          if (id < 0) {
            id = vertexOf[o / 3] = vertices++;
            positions[id * 3] = corners.positions[o]!;
            positions[id * 3 + 1] = corners.positions[o + 1]!;
            positions[id * 3 + 2] = corners.positions[o + 2]!;
          }
          quad[corner] = id;
        }
        // The y component of each triangle's normal (the stand-in mesh's winding: outside is counter-clockwise).
        const a = quad[0]! * 3;
        const b = quad[1]! * 3;
        const c = quad[2]! * 3;
        const d = quad[3]! * 3;
        const ax = positions[a]!;
        const az = positions[a + 2]!;
        const cx = positions[c]! - ax;
        const cz = positions[c + 2]! - az;
        const first = (positions[b + 2]! - az) * cx - (positions[b]! - ax) * cz;
        const second = cz * (positions[d]! - ax) - cx * (positions[d + 2]! - az);
        const up = first > 0 || second > 0;
        const target = up ? upward : others;
        let n = up ? upwardCount : otherCount;
        target[n++] = quad[0]!;
        target[n++] = quad[1]!;
        target[n++] = quad[2]!;
        target[n++] = quad[0]!;
        target[n++] = quad[2]!;
        target[n++] = quad[3]!;
        if (up) upwardCount = n;
        else otherCount = n;
      }
    }
  }
  const count = upwardCount + otherCount;
  const indices = vertices > 65535 ? new Uint32Array(count) : new Uint16Array(count);
  indices.set(upward.subarray(0, upwardCount));
  indices.set(others.subarray(0, otherCount), upwardCount);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions.slice(0, vertices * 3), 3));
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.userData[SILHOUETTE_FOOTPRINT] = upwardCount;
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * The exposed-face mesh of a part in the attribute layout of the smooth mesh (voxelSmoothGeometry.ts): the same
 * names and sizes, so a material written for the smooth mesh draws this one with the shader it already has, and a
 * placed mesh can change from one geometry to the other without a rebuild. Per vertex: `pshade` is the voxel's own
 * palette index (no ramp smoothing), `curvature` 0 (no wear, no edge light) and `vpos` the corner's place on the
 * section's lattice. Built in milliseconds (measured over the 94 library models: 0.4 to 25 ms, 8.5 on average, where
 * the smooth mesh takes 19 to 3350 ms), which is why it stands in for the smooth mesh while that is being built.
 */
export function buildStandInPartGeometry(
  sections: readonly VoxelSection[],
  shape: Readonly<VoxelShape> = voxelShape,
): BufferGeometry {
  return buildPartGeometry(sections, shape, true);
}

function buildPartGeometry(
  sections: readonly VoxelSection[],
  shape: Readonly<VoxelShape>,
  smoothLayout = false,
): BufferGeometry {
  const grids = sections.map(sectionGrid);
  let vertexCount = 0;
  for (const grid of grids) vertexCount += grid.faceCount * 4;
  // Count visible faces first: write GPU-ready arrays directly, without growing and then copying five JS arrays.
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const pindices = new Float32Array(vertexCount);
  const occlusion = new Float32Array(vertexCount);
  const lattice = smoothLayout ? new Float32Array(vertexCount * 3) : null;
  const indices = vertexCount > 65535 ? new Uint32Array((vertexCount / 4) * 6) : new Uint16Array((vertexCount / 4) * 6);
  let vertex = 0;
  let index = 0;
  for (const grid of grids) addSection(grid);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new BufferAttribute(normals, 3));
  geometry.setAttribute('pindex', new BufferAttribute(pindices, 1));
  geometry.setAttribute('occlusion', new BufferAttribute(occlusion, 1));
  if (lattice) {
    geometry.setAttribute('pshade', new BufferAttribute(pindices.slice(), 1));
    geometry.setAttribute('curvature', new BufferAttribute(new Float32Array(vertexCount), 1));
    geometry.setAttribute('vpos', new BufferAttribute(lattice, 3));
  }
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();
  return geometry;

  function addSection(grid: SectionGrid) {
    const { section, raw, filled, cells, faces, faceOffsets, px, pxy } = grid;
    // Each section has its own normal table; models such as the Rhino mix them (see voxelNormals.ts).
    const table = normalTableFor(sectionNormalsMode(section, raw));
    const m = section.transform;
    const corners = sectionCorners(grid, shape.cornerRelax, !!lattice);
    const cornerPositions = corners.positions;
    const cornerLattice = corners.lattice;
    const cornerPosition = corners.at;

    // Keep the original Float32 rounding before blending neighbouring stored normals.
    const exposedNormal = new Float32Array(filled.length * 3);
    const isExposed = new Uint8Array(filled.length);
    for (let v = 0; v < cells.length; v++) {
      if (!faces[v]) continue;
      const k = cells[v]!;
      const n = lookupNormal(table, raw[v * 5 + 4]!);
      exposedNormal[k * 3] = n[0];
      exposedNormal[k * 3 + 1] = n[1];
      exposedNormal[k * 3 + 2] = n[2];
      isExposed[k] = 1;
    }
    const neighbourOffsets = new Int32Array(26);
    const neighbourWeights = new Float64Array(26);
    for (let j = 0; j < neighbourOffsets.length; j++) {
      const t = j * 3;
      neighbourOffsets[j] = NEIGHBOURS[t]! + px * NEIGHBOURS[t + 1]! + pxy * NEIGHBOURS[t + 2]!;
      neighbourWeights[j] = shape.normalBlend / NEIGHBOUR_DISTANCE[j]!;
    }
    const aoOffsets = new Int32Array(6 * 4 * 2);
    for (let j = 0; j < aoOffsets.length; j++) {
      const t = j * 3;
      aoOffsets[j] = FACE_AO[t]! + px * FACE_AO[t + 1]! + pxy * FACE_AO[t + 2]!;
    }

    for (let v = 0; v < cells.length; v++) {
      const mask = faces[v]!;
      // Fully internal voxels contribute neither vertices nor normals to exposed-neighbour blending.
      if (!mask) continue;
      const i = v * 5;
      const vx = raw[i]!;
      const vy = raw[i + 1]!;
      const vz = raw[i + 2]!;
      const c = raw[i + 3]!;
      const own = lookupNormal(table, raw[i + 4]!);
      const k = cells[v]!;
      let bx = own[0];
      let by = own[1];
      let bz = own[2];
      for (let j = 0; j < neighbourOffsets.length; j++) {
        const q = k + neighbourOffsets[j]!;
        if (!isExposed[q]) continue;
        const w = neighbourWeights[j]!;
        bx += exposedNormal[q * 3]! * w;
        by += exposedNormal[q * 3 + 1]! * w;
        bz += exposedNormal[q * 3 + 2]! * w;
      }
      // Rotate by the section transform, then voxel (X fwd, Y left, Z up) to model (x fwd, y up, z right).
      const rx = m[0]! * bx + m[1]! * by + m[2]! * bz;
      const ry = m[4]! * bx + m[5]! * by + m[6]! * bz;
      const rz = m[8]! * bx + m[9]! * by + m[10]! * bz;
      const nl = Math.hypot(rx, ry, rz) || 1;
      const nx0 = rx / nl;
      const ny0 = rz / nl;
      const nz0 = -ry / nl;
      for (let f = 0; f < 6; f++) {
        if (!(mask & (1 << f))) continue;
        const outside = k + faceOffsets[f]!;
        const base = vertex;
        for (let corner = 0; corner < 4; corner++) {
          const cornerIndex = f * 4 + corner;
          const t = cornerIndex * 3;
          const o = cornerPosition(vx + FACE_CORNERS[t]!, vy + FACE_CORNERS[t + 1]!, vz + FACE_CORNERS[t + 2]!);
          const p = vertex * 3;
          positions[p] = cornerPositions[o]!;
          positions[p + 1] = cornerPositions[o + 1]!;
          positions[p + 2] = cornerPositions[o + 2]!;
          if (lattice) {
            lattice[p] = cornerLattice![o]!;
            lattice[p + 1] = cornerLattice![o + 1]!;
            lattice[p + 2] = cornerLattice![o + 2]!;
          }
          // The engine lights a voxel by its stored normal, not its cube faces: keep the smooth retail look.
          normals[p] = nx0;
          normals[p + 1] = ny0;
          normals[p + 2] = nz0;
          pindices[vertex] = c;
          const u = aoOffsets[cornerIndex * 2]!;
          const w = aoOffsets[cornerIndex * 2 + 1]!;
          const s1 = filled[outside + u]!;
          const s2 = filled[outside + w]!;
          const sc = filled[outside + u + w]!;
          const level = s1 && s2 ? 0 : 3 - (s1 + s2 + sc);
          occlusion[vertex] = 1 - AO_LEVELS[level]!;
          vertex++;
        }
        indices[index++] = base;
        indices[index++] = base + 1;
        indices[index++] = base + 2;
        indices[index++] = base;
        indices[index++] = base + 2;
        indices[index++] = base + 3;
      }
    }
  }
}

/**
 * Shared material for callers that pass one to instantiateVoxel. Geometries carry their own palette material (see
 * vpl.ts); this one is used only for geometries that lack it.
 */
export function createVoxelMaterial(nodes?: AtmosphereNodes): MeshStandardNodeMaterial {
  return voxelMaterialFor(null, nodes);
}
/** Voxel light level relative to the flat-ground noon level: 1 shows exactly the table colours at clear noon. */
export const VOXEL_FILL = 1;
export { voxelFill };

const UP = new Vector3(0, 1, 0);
const groundNormal = new Vector3();
const tilt = new Quaternion();
const tiltMatrix = new Matrix4();
/** A unit whose origin is within this height of the ground stands on it and follows its slope. */
const ON_GROUND = 0.05;
/** Keep contact pixels ahead of the deck card's small clearance; never lift the mesh or its shadow. */
export const VOXEL_CLEARANCE = CARD_CLEARANCE + 0.005;

/**
 * Root of a placed voxel unit. Callers set position and rotation (yaw) as for any Object3D; on sloped ground the
 * unit additionally tilts onto the ground's surface, the way the engine applies its ramp matrix to units standing on
 * ramps (applied in world space, after the yaw).
 */
/** Units are numbered as they are made: neighbours on screen get different silhouette codes. */
let nextSilhouetteSerial = 1;

/**
 * One frame copy for every translucent voxel body (three copies once per render per backdrop node): each body mixes
 * against the scene drawn before the first of them, which holds the water and ground under a submerged sub.
 */
let sharedTranslucentBackdrop: ShaderNode | null = null;
function translucentBackdrop(): ShaderNode {
  return (sharedTranslucentBackdrop ??= viewportBackdrop(screenUV));
}

/** Depth-only twins of translucent bodies (VoxelUnit.syncDepthPrepasses): host repaints must leave them alone. */
const depthPrepassTwins = new WeakSet<Object3D>();
export function isDepthPrepassTwin(object: Object3D): boolean {
  return depthPrepassTwins.has(object);
}

/** Normalised depth a translucent body's depth-only twin sits behind its colour pass (orthographic: about a cm). */
const DEPTH_PREPASS_BIAS = 2e-6;

/**
 * Per-unit opacity variants (translucent body, depth-only twin) are per-unit materials (the opacity is the material's),
 * but their derived output and depth graphs depend only on the source graph. Built anew per unit, every node of such
 * a graph had a new id, so three's shader cache key differed and each unit's first translucent frame built its shaders
 * again on the page's thread: about 10 ms per part and pass, 4 to 6 builds per unit (perfopt2 staged 600-unit battle,
 * 2026-11-24). Shared per source graph, all units of a type share one build, as their opaque bodies already do.
 * `setVoxelVariantGraphSharing(false)` restores one graph per unit (review switch; equal pictures either way).
 */
let shareVariantGraphs = true;
const sharedVariantGraphs = new WeakMap<object, Map<string, ShaderNode>>();
export function setVoxelVariantGraphSharing(enabled: boolean): void {
  shareVariantGraphs = enabled;
}
function variantGraph(source: object, key: string, build: () => ShaderNode): ShaderNode {
  if (!shareVariantGraphs) return build();
  let graphs = sharedVariantGraphs.get(source);
  if (!graphs) sharedVariantGraphs.set(source, (graphs = new Map()));
  let graph = graphs.get(key);
  if (!graph) graphs.set(key, (graph = build()));
  return graph;
}

export class VoxelUnit extends Group {
  /** Only body/turret/barrel originals; never infer membership by traversing shadow/reflection/foam children. */
  readonly partMeshes: Mesh[] = [];
  readonly articulation: VoxelArticulation = {};
  /** |TurretOffset| of the model each part came from, parallel to `partMeshes` (see updateCaptureRadius). */
  private readonly partOffsets: number[] = [];
  /** Rotation-independent world radius about the root, including articulated turret offsets. */
  captureRadius = 0;
  private readonly painterDepth = createPainterDepth();
  readonly nativeDepth = createVoxelNativeDepth();
  private readonly silhouetteSerial = nextSilhouetteSerial++;
  /** Whose look this unit takes (vpl.ts meshVehicleLook), shared by its part meshes and read by their water twins. */
  private readonly lookClass: VoxelLookClass = { building: false };
  /** Share of the ground light field this unit takes (vpl.ts meshLocalLight), shared like the look class. */
  private readonly localLight: VoxelLocalLight = { share: 1 };
  private readonly translucentMaterials = new Map<MeshStandardNodeMaterial, MeshStandardNodeMaterial>();
  private readonly depthOnlyMaterials = new Map<MeshStandardNodeMaterial, MeshStandardNodeMaterial>();
  /** Depth-only twin of each part while the body is translucent (see setOpacity). */
  private readonly depthPrepasses = new Map<Mesh, Mesh>();
  bodyOpacity = 1;
  /** Renderer nodes of this unit's materials (instantiateVoxel), for the translucent variant's display cap. */
  voxelNodes: AtmosphereNodes | undefined;
  /** Up vector the game draws this body with (world axes), when its host reports one; null = follow the ground. */
  private surfaceUp: Vector3 | null = null;
  private readonly surfaceUpValue = new Vector3(0, 1, 0);
  /** Inverse of the tilt updateMatrix applied after the yaw; page lookups of the parts take it out again. */
  readonly surfaceTilt: VoxelSurfaceTilt = { inverse: new Matrix3() };

  constructor() {
    super();
    this.painterDepth.bias = VOXEL_CLEARANCE;
    // Left out of water mirror renders whose water its reflection cannot reach (mirrorCull.ts), by its own bounds.
    trackMirrorCullable(this, () => this.mirrorRadius());
  }

  /**
   * World radius about the root holding every part at any facing and articulation: the capture radius (part bounds plus
   * turret offset, root units) at the root's largest world scale, with a quarter cell and a quarter of the radius to
   * spare for a barrel's recoil or pitch about a joint off its own centre.
   */
  private mirrorRadius(): number {
    const e = this.matrixWorld.elements;
    const scale = Math.sqrt(
      Math.max(
        e[0]! ** 2 + e[1]! ** 2 + e[2]! ** 2,
        e[4]! ** 2 + e[5]! ** 2 + e[6]! ** 2,
        e[8]! ** 2 + e[9]! ** 2 + e[10]! ** 2,
      ),
    );
    return this.partMeshes.length ? this.captureRadius * scale * 1.25 + 0.25 : Infinity;
  }

  /** Real meshes share card state and painter bias; shadow twins retain ordinary ground depth. */
  addSourceMesh(mesh: Mesh, turretOffset = 0): void {
    mesh.userData.painterDepth = this.painterDepth;
    mesh.userData.voxelNativeDepth = this.nativeDepth;
    mesh.userData.voxelLookClass = this.lookClass;
    mesh.userData.voxelLocalLight = this.localLight;
    mesh.userData.voxelArticulation = this.articulation;
    mesh.userData.voxelSurfaceTilt = this.surfaceTilt;
    // Each part has an outline of its own for the frame's outline pass (silhouette.ts): a turret over its hull too.
    mesh.userData.silhouette = silhouetteCode(this.silhouetteSerial, this.partMeshes.length);
    this.partMeshes.push(mesh);
    this.partOffsets.push(Math.abs(turretOffset));
    this.updateCaptureRadius();
  }

  /** The radius about the root that holds every part at any facing (its geometry's bounds plus the turret offset). */
  private updateCaptureRadius(): void {
    let radius = 0;
    this.partMeshes.forEach((mesh, index) => {
      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
      const sphere = mesh.geometry.boundingSphere!;
      radius = Math.max(radius, sphere.center.length() + sphere.radius + this.partOffsets[index]!);
    });
    this.captureRadius = radius;
  }

  /**
   * Exchange part geometries in place (`swap`: current geometry -> its replacement), for the parts and for the
   * shadow, foam and reflection twins that draw the same geometry. The unit stays the object it was: its place,
   * facing, turret yaw, materials, opacity, capture membership and depth card are untouched; only what depends on the
   * geometry's bounds is measured again. Returns whether any mesh changed.
   */
  replaceGeometry(swap: ReadonlyMap<BufferGeometry, BufferGeometry>): boolean {
    let changed = false;
    this.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      const next = swap.get(object.geometry as BufferGeometry);
      if (!next) return;
      object.geometry = next;
      changed = true;
    });
    if (changed) this.updateCaptureRadius();
    return changed;
  }

  /** Repaint originals only; retain opacity, native depth and the twins' own materials. */
  replacePartMaterials(materials: MeshStandardNodeMaterial[]): void {
    if (materials.length !== this.partMeshes.length) throw new Error('Incomplete voxel material set');
    this.partMeshes.forEach((mesh, i) => {
      const material = materials[i]!;
      if (!material.depthNode) material.depthNode = voxelNativeDepthNode();
      mesh.material = material;
    });
    setVoxelNativePass(this, this.nativeDepth.enabled !== 0);
  }

  setPainterBias(bias: number): void {
    this.painterDepth.bias = VOXEL_CLEARANCE + bias;
  }

  /**
   * Mark this model as a building's voxel turret: it then takes the scene's look gains like the sprite body it stands
   * on, never the vehicles' own gains and finish (vpl.ts meshVehicleLook).
   */
  setBuildingPart(building: boolean): void {
    this.lookClass.building = building;
  }

  /**
   * Share of the ground-level light field (fires, explosions, lamps) this model takes: atmosphere.ts localLightLift
   * of its height above the ground; 1 (the default) on the ground.
   */
  setLocalLightShare(share: number): void {
    this.localLight.share = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 1;
  }

  /** Whether this model is a building's voxel turret (setBuildingPart). */
  get buildingPart(): boolean {
    return this.lookClass.building;
  }

  /** Additive camera-space bias of the original parts (clearance plus painter bias), world units. */
  get depthBias(): number {
    return this.painterDepth.bias;
  }

  /** Only this unit's original parts use these variants; cached palette sources and every surface twin stay intact. */
  setOpacity(opacity: number): void {
    const next = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;
    if (next === this.bodyOpacity) return;
    this.bodyOpacity = next;
    setVoxelNativePass(this, this.nativeDepth.enabled !== 0);
    this.syncDepthPrepasses();
  }

  /**
   * A translucent body (a submerged or diving submarine, a cloaked unit seen by its owner, a unit being erased) is one
   * layer of the engine's picture at its opacity. Drawn as a transparent mesh without depth writes, every overlapping
   * front face of the redraw (tower over hull, fins, deck boxes) blended on top of the one before, so a 50 % body showed
   * at about 75-90 % with full-strength highlights: a submerged Boomer read as a nearly opaque pale hull where the
   * original shows the water through it (navy_air2 live L16). A depth-only twin of each part, drawn right before it in
   * the transparent queue with the same vertex graph, keeps only the nearest surface; the colour pass then blends that
   * single layer (in display space, see translucentMaterial).
   */
  private syncDepthPrepasses(): void {
    // Review switch: globalThis.__hdDepthPrepass = false draws the old stacked layers.
    const on = this.bodyOpacity < 1 && (globalThis as { __hdDepthPrepass?: boolean }).__hdDepthPrepass !== false;
    for (const mesh of this.partMeshes) {
      let twin = this.depthPrepasses.get(mesh);
      if (!on) {
        if (twin) twin.visible = false;
        continue;
      }
      const drawn = mesh.material as MeshStandardNodeMaterial;
      const source = physicalMaterials.get(drawn) ?? drawn;
      if (!twin) {
        twin = new Mesh(mesh.geometry, this.depthOnlyMaterial(source));
        twin.name = 'voxel-depth-prepass';
        depthPrepassTwins.add(twin);
        // The shared graph reads per-object data (UserDataNode: ground anchor, tint, silhouette) from the drawn mesh.
        twin.userData = mesh.userData;
        twin.castShadow = twin.receiveShadow = false;
        twin.frustumCulled = mesh.frustumCulled;
        const part = mesh;
        // The part's final (smooth) geometry may arrive later: the twin always draws what the part draws.
        twin.onBeforeRender = (_renderer, _scene, _camera, _geometry, material) => {
          if (twin!.geometry !== part.geometry) twin!.geometry = part.geometry;
          bindSlots(material);
        };
        // Exactly the part's world matrix (not identity x parent, which rounds differently): the colour pass then meets
        // the same depth to the last bit (LessEqual) instead of failing in speckles.
        twin.matrixAutoUpdate = false;
        // The twin shares the part's userData (the graph reads per-object data from it), so host repaints that pick
        // meshes by userData (voxelUnits.ts, a projected page arriving late) also hand it the part's colour material:
        // it then drew the whole body opaque under the translucent one (pale hull, dark speckles where the two met,
        // live L19-L29). Before every frame the twin takes the depth-only variant of what the part draws now, and sorts
        // right before it (the part's order changes with its native pass).
        twin.updateMatrixWorld = () => {
          twin!.matrixWorld.copy(part.matrixWorld);
          twin!.matrixWorldNeedsUpdate = false;
          const drawn = part.material as MeshStandardNodeMaterial;
          const wanted = this.depthOnlyMaterial(physicalMaterials.get(drawn) ?? drawn);
          if (twin!.material !== wanted) twin!.material = wanted;
          twin!.renderOrder = part.renderOrder - 0.001;
        };
        mesh.add(twin);
        this.depthPrepasses.set(mesh, twin);
      }
      twin.material = this.depthOnlyMaterial(source);
      twin.renderOrder = mesh.renderOrder - 0.001;
      twin.visible = true;
    }
  }

  private depthOnlyMaterial(source: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
    let material = this.depthOnlyMaterials.get(source);
    if (!material) {
      material = source.clone();
      inheritContactAO(source, material);
      Object.assign(material.userData, source.userData);
      material.name = `${source.name}:depth-prepass`;
      material.colorWrite = false;
      material.depthWrite = true;
      // In the transparent queue, right before its own colour pass (renderOrder - 0.001): drawn with the opaque
      // objects, its depth also hid everything drawn between the two queues behind the hull (the water surface).
      material.transparent = (globalThis as { __hdPrepassOpaque?: boolean }).__hdPrepassOpaque !== true;
      // The colour pass computes the same (native-card) depth in another pipeline, which can round a hair nearer or
      // farther: speckled holes. The twin's depth sits a hair behind, so the colour pass always meets it (LessEqual).
      const sourceDepth = source.depthNode as ShaderNode | null;
      if (sourceDepth && (globalThis as { __hdPrepassBias?: boolean }).__hdPrepassBias !== false) {
        const bias = (globalThis as { __hdPrepassBiasValue?: number }).__hdPrepassBiasValue ?? DEPTH_PREPASS_BIAS;
        material.depthNode = variantGraph(sourceDepth, `depth:${bias}`, () => sourceDepth.add(bias));
      }
      this.depthOnlyMaterials.set(source, material);
    }
    return material;
  }

  /**
   * Picture tint of this unit (objectTint.ts): data of its part meshes, read by the shared graph when each is drawn.
   * Shadow, foam and reflection twins keep their own look.
   */
  setTint(tint: ObjectTint | undefined): void {
    for (const mesh of this.partMeshes) setMeshObjectTint(mesh, tint);
  }

  /**
   * Per-unit emission boost for projected turret/barrel parts (e.g. SREF prism charge stages 0..3). Hull and ground
   * shadow twins never emit.
   */
  setTurretEmissionBoost(boost: number | undefined): void {
    for (const mesh of this.partMeshes) {
      if (mesh.userData.voxelRole !== 'body') setMeshEmissionBoost(mesh, boost);
    }
  }

  translucentMaterial(source: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
    let material = this.translucentMaterials.get(source);
    if (!material) {
      material = source.clone();
      inheritContactAO(source, material);
      // three's clone leaves userData empty; its values are nodes the scene pass reads from the drawn material (the
      // silhouette code). Without them the variant's shader did not build ("Type 'null' not found") and a unit being
      // erased by a Chrono Legionnaire, or seen through its cloak, was drawn as a solid black shape.
      Object.assign(material.userData, source.userData);
      material.name = `${source.name}:translucent`;
      material.transparent = true;
      material.depthWrite = false;
      // The engine blends a translucent body (submerged sub, cloak) at 50 % from palette colours that never exceed
      // white: no pixel brighter than half white over the water. The HD body's highlights reach far above display
      // white before tone mapping, so at 50 % they stayed bright (Boomer submerged: max 219 vs the original's 159,
      // p95 +32 %, live L17). The variant keeps its colour inside display white (hue kept) before it is blended.
      const sourceOutput = source.outputNode as ShaderNode | null;
      const review = globalThis as { __hdTranslucentCap?: boolean; __hdTranslucentDisplayMix?: boolean };
      const exposure = voxelLightingFor(this.voxelNodes).sceneExposure;
      const graphKey = `translucent:${(exposure as { id?: number }).id}:${review.__hdTranslucentCap !== false}:${review.__hdTranslucentDisplayMix !== false}`;
      if (sourceOutput)
        material.outputNode = variantGraph(sourceOutput, graphKey, () => {
          const lit: ShaderNode =
            review.__hdTranslucentCap !== false
              ? withinDisplay(sourceOutput.rgb, exposure, float(1))
              : sourceOutput.rgb;
          const a: ShaderNode = sourceOutput.a;
          let colour: ShaderNode = lit;
          // The engine mixes the translucent body with what is below in 16-bit DISPLAY colours (50 % of each). A linear
          // mix of a light hull over dark water is brighter: about +14 % on a submerged Boomer (live L30-L31). As the
          // effect cards do (live/effectSprites.ts), mix in display space against the frame drawn so far and pick the
          // colour C so that normal blending (a * C + (1 - a) * below) lands exactly on that mix. The exposure is a
          // per-channel scale, which the power-law transfer carries through the mix, so unexposed values mix directly.
          if (review.__hdTranslucentDisplayMix !== false) {
            const below: ShaderNode = translucentBackdrop().rgb.max(0);
            const belowDisplay: ShaderNode = sRGBTransferOETF(below);
            const bodyDisplay: ShaderNode = sRGBTransferOETF(lit.max(0));
            const mixed: ShaderNode = sRGBTransferEOTF(mix(belowDisplay, bodyDisplay, a));
            colour = mixed.sub(below.mul(float(1).sub(a))).div(max(a, 1e-4));
          }
          return vec4(colour, a);
        });
      this.translucentMaterials.set(source, material);
      physicalMaterials.set(material, source);
      registerVoxelReflectionVariant(material, source);
    }
    material.opacity = source.opacity * this.bodyOpacity;
    return material;
  }

  disposeOpacityMaterials(): void {
    for (const material of this.translucentMaterials.values()) material.dispose();
    this.translucentMaterials.clear();
    for (const material of this.depthOnlyMaterials.values()) material.dispose();
    this.depthOnlyMaterials.clear();
    for (const twin of this.depthPrepasses.values()) twin.removeFromParent();
    this.depthPrepasses.clear();
  }

  /** The host's own tilt replaces the ground lookup (a locomotor that never tilts passes straight up). */
  setSurfaceUp(up: Vector3 | null): void {
    this.surfaceUp = up ? this.surfaceUpValue.copy(up).normalize() : null;
  }

  override updateMatrix(): void {
    let up: Vector3 | null = this.surfaceUp;
    if (!up) {
      const ground = groundOf(this);
      const { x, y, z } = this.position;
      if (ground?.normal && Math.abs(y - ground.height(x, z)) < ON_GROUND) {
        ground.normal(x, z, groundNormal);
        up = groundNormal;
      }
    }
    if (up) {
      tilt.setFromUnitVectors(UP, up);
      this.surfaceTilt.inverse.setFromMatrix4(tiltMatrix.makeRotationFromQuaternion(tilt)).transpose();
      this.matrix.compose(this.position, tilt.multiply(this.quaternion), this.scale);
    } else {
      this.surfaceTilt.inverse.identity();
      this.matrix.compose(this.position, this.quaternion, this.scale);
    }
    this.matrixWorldNeedsUpdate = true;
  }

  override updateMatrixWorld(force?: boolean): void {
    super.updateMatrixWorld(force);
    // Static maps acquire terrain tilt only after attachment to the renderer's scene. Keep their card bottom
    // current too; source matrices are already posed here, and twins never participate in the bounds.
    if (this.nativeDepth.enabled)
      this.nativeDepth.bottom = voxelBitmapBottom(this.partMeshes, this.nativeDepth.anchor, false);
  }
}

const nativeMaterials = new WeakMap<MeshStandardNodeMaterial, MeshStandardNodeMaterial>();
const physicalMaterials = new WeakMap<MeshStandardNodeMaterial, MeshStandardNodeMaterial>();
const physicalOrders = new WeakMap<Mesh, number>();

/** Shared source materials stay physical; a source's disposal owns its transparent native-card variant too. */
function nativeVoxelMaterial(source: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
  let material = nativeMaterials.get(source);
  if (!material) {
    material = source.clone();
    inheritContactAO(source, material);
    // three's clone drops userData: the variant writes the same silhouette code as its source.
    material.userData.silhouetteNode = source.userData.silhouetteNode;
    material.name = `${source.name}:native-ground`;
    material.transparent = true;
    material.depthWrite = true;
    nativeMaterials.set(source, material);
    physicalMaterials.set(material, source);
    registerVoxelReflectionVariant(material, source);
    const variant = material;
    source.addEventListener('dispose', () => variant.dispose());
  }
  return material;
}

function setVoxelNativePass(root: VoxelUnit, enabled: boolean): void {
  for (const mesh of root.partMeshes) {
    const material = mesh.material as MeshStandardNodeMaterial;
    const source = physicalMaterials.get(material) ?? material;
    if (enabled) {
      if (!physicalOrders.has(mesh)) physicalOrders.set(mesh, mesh.renderOrder);
      // DoorAnim is a color-only layer at 4.001. Unit color follows it while body depth still rejects hidden units.
      mesh.renderOrder = NATIVE_UNIT_RENDER_ORDER;
      mesh.material = root.bodyOpacity < 1 ? root.translucentMaterial(source) : nativeVoxelMaterial(source);
    } else {
      mesh.material = root.bodyOpacity < 1 ? root.translucentMaterial(source) : source;
      const order = physicalOrders.get(mesh);
      if (order !== undefined) {
        mesh.renderOrder = order;
        physicalOrders.delete(mesh);
      }
    }
  }
}

const cardExtent = createVoxelCardExtent();

/**
 * Update after posing all parts. Non-ground layers opt out without changing shared materials or geometry. `ties`
 * lowers the bonus of a unit whose card nearly ties with a static depth-writing card (see VoxelCardTies).
 */
export function updateVoxelNativeDepth(
  unit: Object3D | { root: Object3D },
  anchor: Vector3,
  bonus = 0,
  enabled = true,
  ties?: VoxelCardTies | null,
): void {
  const root = unit instanceof Object3D ? unit : unit.root;
  if (!(root instanceof VoxelUnit)) return;
  root.nativeDepth.enabled = enabled ? 1 : 0;
  root.nativeDepth.anchor.copy(anchor);
  root.nativeDepth.bonus = bonus;
  if (enabled) {
    const bottom = (root.nativeDepth.bottom = voxelBitmapBottom(root.partMeshes, anchor));
    if (ties)
      root.nativeDepth.bonus += ties.tieBonus(
        anchor,
        bottom,
        bonus,
        root.depthBias,
        voxelCardExtent(root.partMeshes, anchor, bottom, bonus, cardExtent, false),
      );
  }
  setVoxelNativePass(root, enabled);
}

/**
 * A placed vehicle: parts share the body transform; turret and barrel yaw together around the turret offset. Voxel
 * meshes neither cast nor receive the scene's sun shadows: every part instead gets flattened contact-shadow twins
 * on the ground below the unit, plus water-only foam/reflection twins (see voxelShadow.ts).
 */
export function instantiateVoxel(
  parts: VoxelGeometry[],
  material: MeshStandardNodeMaterial,
  nodes?: AtmosphereNodes,
): { root: VoxelUnit; turret?: Group } {
  const root = new VoxelUnit();
  root.voxelNodes = nodes;
  let turret: Group | undefined;
  const meshes: Mesh[] = [];
  for (const part of parts) {
    const mesh = new Mesh(part.geometry, part.material ?? material);
    // Lets a 'parts' contact cast tell the barrel from the turret (voxelShadow.ts).
    mesh.userData.voxelRole = part.role;
    // Palette and projected materials share one shader graph; this mesh's palette and part are bound per draw.
    mesh.onBeforeRender = bindSlotsBeforeRender;
    const sourceMaterial = part.material ?? material;
    // Palette materials are shared. The node reads the currently rendered mesh's depth slot.
    if (!sourceMaterial.depthNode) sourceMaterial.depthNode = voxelNativeDepthNode();
    root.addSourceMesh(mesh, part.turretOffset);
    setObjectGroundAnchor(mesh, root);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    meshes.push(mesh);
    if (part.role === 'body') {
      root.add(mesh);
      continue;
    }
    if (!turret) {
      turret = new Group();
      root.articulation.joint = turret;
      turret.position.set(part.turretOffset, 0, 0);
      root.add(turret);
    }
    turret.add(mesh);
  }
  // Surface twins after all parts: the scene graph updates children in order, so source world matrices are current.
  const penumbra = new Map<Mesh, VoxelShadowMesh[]>();
  for (let copy = 0; copy < SHADOW_COPIES.length; copy++)
    for (const mesh of meshes) {
      const twin = root.add(new VoxelShadowMesh(mesh, nodes, copy)).children.at(-1) as VoxelShadowMesh;
      if (copy > 0) penumbra.set(mesh, [...(penumbra.get(mesh) ?? []), twin]);
    }
  for (let copy = 0; copy < SHADOW_COPIES.length; copy++)
    for (const mesh of meshes) root.add(new VoxelWaterMesh(mesh, nodes, 'foam', copy));
  for (const mesh of meshes) root.add(new VoxelWaterMesh(mesh, nodes, 'reflection'));
  const hull = meshes.find((mesh) => mesh.parent === root);
  if (hull) root.add(new VoxelSoftContactMesh(hull, nodes));
  // After every twin: a batch decides from its twins' state of the frame (see VoxelShadowBatch).
  for (const twins of penumbra.values()) {
    const batch = new VoxelShadowBatch(twins, nodes);
    root.add(batch);
    root.addEventListener('removed', () => batch.release());
  }
  return { root, turret };
}
