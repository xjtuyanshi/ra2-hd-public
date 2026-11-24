import { setShadowGround, VoxelShadowMesh } from '../src/ra2/voxelShadow';
import { voxelRelativeYaw, meshRelativeYaw } from '../src/ra2/voxelArticulation';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DataTexture,
  DataArrayTexture,
  DirectionalLight,
  HemisphereLight,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix3,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  Quaternion,
  RedFormat,
  RGBAFormat,
  Scene,
  Texture,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { lights, positionGeometry, uniform, vec3 } from 'three/tsl';
import { AtmosphereNodes } from '../src/atmosphere';
import { bindSlots, hasSlotBinder } from '../src/materialSlots';
import {
  toneHouseColour,
  houseHueWeight,
  facingFromMatrix,
  parseVoxelProjectionIndex,
  parseVoxelProjectionManifest,
  projectionSmoothVoxelOptions,
  projectVoxelPoint,
  projectionFramePair,
  projectionYawPair,
  type VoxelProjectionManifest,
} from '../src/ra2/voxelProjectionMath';
import {
  createVoxelProjectionPart,
  PROJECTION_TABLE_FRAMES,
  VoxelProjectionInputs,
  manifestPartsFor,
  projectionParts,
  voxelProjectionFor,
  voxelProjectionLibrary,
} from '../src/ra2/voxelProjection';
import {
  meshEmissionBoost,
  voxelEmissionBoost,
  voxelLightingFor,
  voxelMaterialFor,
  voxelProjectedMaterialFor,
} from '../src/ra2/vpl';
import { voxelPbrFor, voxelPbrMaterialFor } from '../src/ra2/voxelPbr';
import {
  VOXEL_REFLECTION_AMBIENT,
  VOXEL_REFLECTION_TINT,
  voxelReflectionColour,
} from '../src/ra2/voxelReflectionColour';
import {
  buildVoxelGeometry,
  instantiateVoxel,
  isDepthPrepassTwin,
  projectVoxelMaterials,
  updateVoxelNativeDepth,
  VoxelUnit as VoxelRoot,
} from '../src/ra2/voxels';
import { buildSmoothVoxelGeometry } from '../src/ra2/voxelSmoothGeometry';
import { smoothVoxelOptions, buildSmoothSection, type SmoothMeshData } from '../src/ra2/voxelSmooth';
import { smoothVoxelPartGeometries } from '../src/ra2/voxelSmoothGeometry';
import type { SmoothSectionBuilder } from '../src/ra2/voxelSmoothPool';
import { syntheticSection } from './fixtures/syntheticVoxels';
import type { VoxelModel } from '../../ra2-assets/src/manifest';
import { VoxelUnits } from '../src/live/voxelUnits';
import type { HdRenderer } from '../src/HdRenderer';
import type { HdWorld } from '../src/ra2/world';
import type { Ra2Cache } from '../src/ra2/cache';
import { voxelLookParams } from '../sandbox/look';
import { selectVoxelTurretModel } from '../src/ra2/voxelTurrets';

function manifest(turret = true): VoxelProjectionManifest {
  const part = (name: string) => ({
    colour: `HTNK_${name}.png`,
    paint: `HTNK_${name}_paint.png`,
    size: [320, 32] as [number, number],
    frames: Array.from({ length: 16 }, (_, i) => ({
      k: i * 2,
      facing: i * 16,
      pivot: [i * 20 + 8, 24] as [number, number],
      rect: [i * 20 + 1, 1, 16, 16] as [number, number, number, number],
    })),
  });
  return {
    version: 1,
    type: 'HTNK',
    frames: 16,
    facingStep: 16,
    scale: 1.5,
    jacobian: [
      [180, 0, -180],
      [90, -220.45407, 90],
    ],
    house: { first: 16, count: 16 },
    parts: { body: part('body'), ...(turret ? { turret: part('turret') } : {}) },
    registration: [],
  };
}

function turretManifest(type = 'X:turret'): VoxelProjectionManifest {
  const spec = manifest();
  return { ...spec, type, parts: { turret: spec.parts.turret! } };
}

const model: VoxelModel = {
  id: 'HTNK',
  palette: 'unit',
  normalsMode: 4,
  turretOffset: 48,
  parts: (['body', 'turret', 'barrel'] as const).map((role) => ({ role, sections: [syntheticSection(2, true)] })),
};

const turretModel: VoxelModel = {
  ...model,
  id: 'X:turret',
  parts: model.parts.filter(({ role }) => role !== 'body'),
};

function worldMatrix(facing: number): Matrix4 {
  return new Matrix4().makeRotationY(Math.PI / 2 - (facing * 2 * Math.PI) / 256);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('voxel projection coordinate contract', () => {
  it.each([0, 8, 64, 127.5, 128, 192, 255, 255.75])('gets facing %s from the complete world matrix', (facing) => {
    const m = worldMatrix(facing).scale(new Vector3(2, 0.7, 1.5));
    m.setPosition(66.5, 0.8165, 53.5);
    expect(facingFromMatrix(m.elements)).toBeCloseTo(facing, 10);
  });
  it('includes the parent transform/ground tilt and wraps the last pair towards zero', () => {
    expect(projectionFramePair(255, 32)).toEqual({ k0: 31, k1: 0, w: 0.875 });
    expect(projectionFramePair(-1, 32)).toEqual(projectionFramePair(255, 32));
    expect(projectionFramePair(256, 32)).toEqual({ k0: 0, k1: 1, w: 0 });
    expect(projectionFramePair(252, 32, 0).w).toBe(1);
    expect(projectionFramePair(250, 32, 0).w).toBe(0);
    expect(projectionFramePair(24, 16)).toEqual({ k0: 1, k1: 2, w: 0.5 });
    const parent = new Matrix4().makeRotationFromQuaternion(
      new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 0.12),
    );
    const m = parent
      .multiply(worldMatrix(77))
      .scale(new Vector3(1.3, 0.8, 1.1))
      .setPosition(20, 40, 60);
    const axis = new Vector3(1, 0, 0).transformDirection(m);
    const theta = Math.atan2(-axis.z, axis.x);
    expect(facingFromMatrix(m.elements)).toBeCloseTo(((Math.PI / 2 - theta) * 256) / (2 * Math.PI));
  });
  it('projects through pivot + J * R * M with translation excluded and scale/tilt retained', () => {
    const spec = manifest();
    const m = new Matrix4()
      .makeRotationX(0.13)
      .multiply(worldMatrix(53))
      .scale(new Vector3(2, 0.8, 1.3));
    m.setPosition(66.5, 0.8165, 53.5);
    const frame = spec.parts.body!.frames[6]!;
    const local: [number, number, number] = [0.4, 0.15, -0.22];
    const translated = new Vector3(...local).applyMatrix4(m).sub(new Vector3().setFromMatrixPosition(m));
    const theta = Math.atan2(-m.elements[2]!, m.elements[0]!);
    translated.applyAxisAngle(new Vector3(0, 1, 0), Math.PI / 2 - (frame.facing * 2 * Math.PI) / 256 - theta);
    const expected = spec.jacobian.map((j, i) => frame.pivot[i]! + new Vector3(...j).dot(translated));
    const result = projectVoxelPoint(local, m.elements, frame, spec.jacobian);
    result.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 10));
    expect(projectVoxelPoint([0, 0, 0], m.elements, frame, spec.jacobian)).toEqual(frame.pivot);
  });
});

describe('voxel projection on a tilted body', () => {
  // The engine's edge-ramp matrix is a 29.31 degree rotation about a horizontal axis (src/games/yr/unitTilt.ts).
  const ramp = (29.31 * Math.PI) / 180;
  const tilts: [string, Vector3][] = [
    ['east edge ramp', new Vector3(Math.sin(ramp), Math.cos(ramp), 0)],
    ['north edge ramp', new Vector3(0, Math.cos(ramp), -Math.sin(ramp))],
    ['corner ramp', new Vector3(0.26, 0.93, -0.26).normalize()],
  ];
  const tilted = (facing: number, up: Vector3) => {
    const tilt = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), up);
    const untilt = new Matrix3().setFromMatrix4(new Matrix4().makeRotationFromQuaternion(tilt)).transpose();
    const m = new Matrix4().makeRotationFromQuaternion(tilt).multiply(worldMatrix(facing));
    m.setPosition(66.5, 0.8165, 53.5);
    return { m, untilt };
  };
  it.each(tilts)('keeps every body point on its level page pixel and facing on an %s', (_name, up) => {
    const spec = manifest();
    const local: [number, number, number] = [0.4, 0.15, -0.22];
    for (const facing of [0, 37, 64, 128, 200.5]) {
      const { m, untilt } = tilted(facing, up);
      expect(facingFromMatrix(m.elements, untilt.elements)).toBeCloseTo(facing, 8);
      for (const frame of [spec.parts.body!.frames[3]!, spec.parts.body!.frames[9]!]) {
        const level = projectVoxelPoint(local, worldMatrix(facing).elements, frame, spec.jacobian);
        const onRamp = projectVoxelPoint(local, m.elements, frame, spec.jacobian, untilt.elements);
        onRamp.forEach((v, i) => expect(v).toBeCloseTo(level[i]!, 8));
      }
    }
  });
  it('without the untilt a tilted body samples a different pixel (the level picture seen through a tilted window)', () => {
    const spec = manifest();
    const { m } = tilted(64, tilts[0]![1]);
    const frame = spec.parts.body!.frames[4]!;
    const local: [number, number, number] = [0.4, 0.15, -0.22];
    const level = projectVoxelPoint(local, worldMatrix(64).elements, frame, spec.jacobian);
    const raw = projectVoxelPoint(local, m.elements, frame, spec.jacobian);
    expect(Math.hypot(raw[0] - level[0], raw[1] - level[1])).toBeGreaterThan(1);
  });
  it('a voxel root publishes the inverse of the tilt it applies, and identity when level', () => {
    const root = new VoxelRoot();
    root.rotation.y = 0.7;
    root.setSurfaceUp(tilts[2]![1]);
    root.updateMatrix();
    const yawOnly = new Matrix4().makeRotationY(0.7);
    const back = new Matrix4()
      .setFromMatrix3(root.surfaceTilt.inverse)
      .multiply(new Matrix4().extractRotation(root.matrix));
    back.elements.forEach((v, i) => expect(v).toBeCloseTo(yawOnly.elements[i]!, 8));
    root.setSurfaceUp(new Vector3(0, 1, 0));
    root.updateMatrix();
    expect(root.surfaceTilt.inverse.elements).toEqual(new Matrix3().elements);
    root.setSurfaceUp(null);
    root.updateMatrix();
    expect(root.surfaceTilt.inverse.elements).toEqual(new Matrix3().elements);
  });
});

describe('projection manifest validation', () => {
  it('validates eight aligned relative-yaw layers and wraps positive local yaw independently of facing', () => {
    const spec = manifest();
    for (const shadow of [
      null,
      {},
      { layers: [] },
      { layers: Array(7).fill('x.png') },
      { layers: [...Array(7).fill('x.png'), '../x.png'] },
    ]) {
      expect(() => parseVoxelProjectionManifest({ ...spec, parts: { body: { ...spec.parts.body!, shadow } } })).toThrow(
        'shadow',
      );
    }
    const layers = Array.from({ length: 8 }, (_, i) => `shadow_${i}.png`);
    spec.parts.body!.shadow = { layers };
    expect(parseVoxelProjectionManifest(spec).parts.body!.shadow!.layers).toEqual(layers);
    expect(projectionYawPair(0)).toEqual({ k0: 0, k1: 1, w: 0 });
    expect(projectionYawPair(Math.PI / 2)).toEqual({ k0: 2, k1: 3, w: 0 });
    expect(projectionYawPair(-Math.PI / 8)).toEqual({ k0: 7, k1: 0, w: 0.5 });
    expect(projectionYawPair(2 * Math.PI + Math.PI / 8).w).toBeCloseTo(0.5);
  });
  it('reads the root-owned joint on each draw, including direct Group turns, twins and separate instances', () => {
    const nodes = new AtmosphereNodes();
    const material = voxelMaterialFor(null, nodes);
    const parts = buildVoxelGeometry(model, null, nodes);
    const first = instantiateVoxel(parts, material, nodes),
      second = instantiateVoxel(parts, material, nodes);
    const body = first.root.partMeshes[0]!;
    expect(first.root.articulation.joint).toBe(first.turret);
    first.turret!.rotation.y = Math.PI / 2;
    first.root.rotation.y = 1.7;
    expect(voxelRelativeYaw(body)).toBe(Math.PI / 2);
    expect(voxelRelativeYaw(second.root.partMeshes[0])).toBe(0);
    const twin = new Mesh();
    Object.assign(twin, { source: body });
    expect(voxelRelativeYaw(twin)).toBe(Math.PI / 2);
    // A notification-free turn is the shooter's path; the per-object uniform must read it again.
    first.turret!.rotation.y = -Math.PI;
    meshRelativeYaw.update({ object: twin });
    expect(meshRelativeYaw.value).toBe(-Math.PI);
    meshRelativeYaw.update({ object: second.root.partMeshes[0] });
    expect(meshRelativeYaw.value).toBe(0);
    first.root.replaceGeometry(new Map([[parts[0]!.geometry, parts[1]!.geometry]]));
    expect(voxelRelativeYaw(body)).toBe(-Math.PI);
    expect(voxelRelativeYaw(new Mesh())).toBe(0);
    for (const part of parts) part.geometry.dispose();
    nodes.dispose();
  });
  it('validates optional soft contact footprints without changing legacy manifests', () => {
    const contactAO = { transmission: 0.6, softness: 0.055, offset: 0.4 };
    expect(parseVoxelProjectionManifest(manifest()).contactAO).toBeUndefined();
    expect(parseVoxelProjectionManifest({ ...manifest(), contactAO }).contactAO).toEqual(contactAO);
    for (const bad of [
      null,
      true,
      [],
      {},
      { ...contactAO, softness: 0 },
      { ...contactAO, transmission: NaN },
      { ...contactAO, offset: 2 },
      { ...contactAO, softness: '0.05' },
    ])
      expect(() => parseVoxelProjectionManifest({ ...manifest(), contactAO: bad })).toThrow('contact AO');
  });

  it('validates optional cast fields, including every finite boundary', () => {
    const ao = { transmission: 0.6, softness: 0.055, offset: 0.4 };
    const cast = { transmission: 0.45, length: 0.25, spread: 1.5, fade: 0.5 };
    for (const valid of [
      cast,
      { transmission: 0.1, length: 1, spread: 0, fade: 0 },
      { transmission: 1, length: Number.MIN_VALUE, spread: 4, fade: 1 },
      { ...cast, shape: 'geometry', stretch: 3, penumbra: 0.012 },
      { ...cast, shape: 'sweep', stretch: 0.5, penumbra: 0 },
      { ...cast, stretch: 4, penumbra: 0.25 },
      { ...cast, shape: 'parts', stretch: 1, penumbra: 0.025, barrel: 0.35 },
      { ...cast, shape: 'parts', barrel: 0.1 },
      { ...cast, barrel: 1 },
      { ...cast, shape: 'parts', blend: true },
      { ...cast, shape: 'parts', penumbra: 0.025, barrel: 0.35, blend: 0.5 },
      { ...cast, blend: 0 },
      { ...cast, blend: 1 },
      { ...cast, shape: 'parts', scene: true },
      { ...cast, scene: false },
    ])
      expect(
        parseVoxelProjectionManifest({ ...manifest(), contactAO: { ...ao, cast: valid } }).contactAO?.cast,
      ).toEqual(valid);
    const invalid: unknown[] = [null, true, [], {}, 'cast'];
    for (const [key, values] of Object.entries({
      transmission: [0.099, 1.01],
      length: [0, -0.1, 1.01],
      spread: [-0.1, 4.01],
      fade: [-0.1, 1.01],
    }))
      for (const value of [...values, NaN, Infinity, -Infinity, null, true, '0.5', undefined])
        invalid.push({ ...cast, [key]: value });
    for (const [key, values] of Object.entries({
      shape: ['projected', '', null, true, 1],
      stretch: [0.49, 4.01, NaN, Infinity, null, true, '2'],
      penumbra: [-0.01, 0.26, NaN, Infinity, null, true, '0.02'],
      barrel: [0.099, 1.01, NaN, Infinity, null, true, '0.4'],
      blend: [-0.01, 1.01, NaN, Infinity, null, 'true'],
      scene: [null, 1, 0, 'true'],
    }))
      for (const value of values) invalid.push({ ...cast, [key]: value });
    for (const bad of invalid)
      expect(() => parseVoxelProjectionManifest({ ...manifest(), contactAO: { ...ao, cast: bad } })).toThrow(
        'contact AO cast',
      );
  });

  it('validates opt-in house tone and retains the legacy house contract', () => {
    const house = { first: 16, count: 16 };
    const tone = { lightness: [-0.08, 0.85], chroma: 0.6, gamma: 1 };
    expect(parseVoxelProjectionManifest(manifest()).house).toEqual(house);
    for (const valid of [
      tone,
      { lightness: [-1, 2], chroma: 0, gamma: 4 },
      { lightness: [1, Number.MIN_VALUE], chroma: 2, gamma: Number.MIN_VALUE },
    ])
      expect(parseVoxelProjectionManifest({ ...manifest(), house: { ...house, tone: valid } }).house?.tone).toEqual(
        valid,
      );
    const extended = { lightness: [0, 0.93, 1.64], chroma: [0.35, 0.57], gamma: 0.7 };
    expect(parseVoxelProjectionManifest({ ...manifest(), house: { ...house, tone: extended } }).house?.tone).toEqual(
      extended,
    );
    for (const hue of [
      [108, 30, -40, 0.88],
      [0, Number.MIN_VALUE, -180, 2],
      [360, 179.9, 180, Number.MIN_VALUE],
    ])
      expect(
        parseVoxelProjectionManifest({ ...manifest(), house: { ...house, tone: { ...tone, hue } } }).house?.tone,
      ).toEqual({ ...tone, hue });
    const invalid: unknown[] = [
      null,
      true,
      [],
      {},
      { ...tone, lightness: [0] },
      { ...tone, lightness: [0, 1, 0] },
      { ...tone, lightness: [0, 1, 4.5] },
      { ...tone, lightness: [0, 1, 1, 1] },
      { ...tone, chroma: [0.5] },
      { ...tone, chroma: [0.5, 2.5] },
      { ...tone, chroma: [-0.1, 0.5] },
      { ...tone, hue: [108, 30, -40] },
      { ...tone, hue: [108, 30, -40, 0.88, 1] },
      { ...tone, hue: [-1, 30, -40, 0.88] },
      { ...tone, hue: [361, 30, -40, 0.88] },
      { ...tone, hue: [108, 0, -40, 0.88] },
      { ...tone, hue: [108, 180, -40, 0.88] },
      { ...tone, hue: [108, 30, -181, 0.88] },
      { ...tone, hue: [108, 30, 181, 0.88] },
      { ...tone, hue: [108, 30, -40, 0] },
      { ...tone, hue: [108, 30, -40, 2.01] },
      { ...tone, hue: [108, 30, NaN, 0.88] },
      { ...tone, hue: [108, 30, '-40', 0.88] },
      { ...tone, hue: null },
    ];
    for (const bad of [-1.01, 1.01, NaN, Infinity, null, true, '0']) invalid.push({ ...tone, lightness: [bad, 1] });
    for (const bad of [0, -0.1, 2.01, NaN, Infinity, null, true, '1']) invalid.push({ ...tone, lightness: [0, bad] });
    for (const [key, values] of Object.entries({ chroma: [-0.1, 2.01], gamma: [0, -0.1, 4.01] }))
      for (const value of [...values, NaN, Infinity, null, true, '1', undefined])
        invalid.push({ ...tone, [key]: value });
    for (const bad of invalid)
      expect(() => parseVoxelProjectionManifest({ ...manifest(), house: { ...house, tone: bad } })).toThrow(
        'house tone',
      );
  });

  it('applies the lightness power and the lightness-dependent chroma factor', () => {
    const tone = {
      lightness: [0, 0.93, 1.64] as [number, number, number],
      chroma: [0.35, 0.57] as [number, number],
      gamma: 0.7,
    };
    const oklabL = (rgb: [number, number, number]) => {
      const lms = [
        0.4122214708 * rgb[0] + 0.5363325363 * rgb[1] + 0.0514459929 * rgb[2],
        0.2119034982 * rgb[0] + 0.6806995451 * rgb[1] + 0.1073969566 * rgb[2],
        0.0883024619 * rgb[0] + 0.2817188376 * rgb[1] + 0.6299787005 * rgb[2],
      ].map(Math.cbrt);
      return 0.2104542553 * lms[0]! + 0.793617785 * lms[1]! - 0.0040720468 * lms[2]!;
    };
    for (const rgb of [
      [1, 0.01, 0.01],
      [0.98, 1, 0.005],
    ] as [number, number, number][]) {
      const toned = toneHouseColour(rgb, tone);
      expect(oklabL(toned)).toBeCloseTo(0.93 * Math.pow(oklabL(rgb), 1.64), 5);
    }
    // Same as the two-number form when p = 1 and c1 = 0.
    const short = { lightness: [-0.08, 0.85] as [number, number], chroma: 0.6, gamma: 1 };
    const long = {
      lightness: [-0.08, 0.85, 1] as [number, number, number],
      chroma: [0.6, 0] as [number, number],
      gamma: 1,
    };
    toneHouseColour([0.7, 0.2, 0.1], long).forEach((n, i) =>
      expect(n).toBeCloseTo(toneHouseColour([0.7, 0.2, 0.1], short)[i]!, 12),
    );
  });

  it('turns only paints inside the hue band and fades the band out at its edge', () => {
    const base = { lightness: [0, 1] as [number, number], chroma: 1, gamma: 1 };
    const band = { ...base, hue: [108, 30, -40, 0.85] as [number, number, number, number] };
    const lab = (rgb: [number, number, number]) => {
      const lms = [
        0.4122214708 * rgb[0] + 0.5363325363 * rgb[1] + 0.0514459929 * rgb[2],
        0.2119034982 * rgb[0] + 0.6806995451 * rgb[1] + 0.1073969566 * rgb[2],
        0.0883024619 * rgb[0] + 0.2817188376 * rgb[1] + 0.6299787005 * rgb[2],
      ].map(Math.cbrt);
      return [
        0.2104542553 * lms[0]! + 0.793617785 * lms[1]! - 0.0040720468 * lms[2]!,
        1.9779984951 * lms[0]! - 2.428592205 * lms[1]! + 0.4505937099 * lms[2]!,
        0.0259040371 * lms[0]! + 0.7827717662 * lms[1]! - 0.808675766 * lms[2]!,
      ];
    };
    const hueOf = (rgb: [number, number, number]) => {
      const [, a, b] = lab(rgb);
      return (Math.atan2(b!, a!) * 180) / Math.PI;
    };
    // Lemon yellow sits at the band centre: hue turns by the full shift toward orange, lightness by the full factor.
    const lemon: [number, number, number] = [0.55, 0.52, 0.12]; // in gamut after the turn (no clamp)
    const gold = toneHouseColour(lemon, band);
    expect(Math.abs(hueOf(lemon) - 108)).toBeLessThan(3);
    expect(hueOf(gold)).toBeCloseTo(hueOf(lemon) - 40 * houseHueWeight(lab(lemon)[1]!, lab(lemon)[2]!, band.hue), 3);
    expect(lab(gold)[0]).toBeCloseTo(
      lab(lemon)[0]! * (1 - 0.15 * houseHueWeight(lab(lemon)[1]!, lab(lemon)[2]!, band.hue)),
      4,
    );
    expect(hueOf(gold)).toBeLessThan(hueOf(lemon) - 30);
    // Red, green, blue and greys are outside the band and unchanged.
    for (const rgb of [
      [0.6, 0.02, 0.02],
      [0.02, 0.5, 0.03],
      [0.02, 0.05, 0.6],
      [0.3, 0.3, 0.3],
      [0, 0, 0],
    ] as [number, number, number][])
      toneHouseColour(rgb, band).forEach((n, i) => expect(n).toBeCloseTo(toneHouseColour(rgb, base)[i]!, 10));
    // The weight is 1 at the centre, 0 at and past the edge, and smooth between.
    const at = (deg: number) =>
      houseHueWeight(Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180), band.hue);
    expect(at(108)).toBeCloseTo(1, 12);
    expect(at(138)).toBeCloseTo(0, 12);
    expect(at(78)).toBeCloseTo(0, 12);
    expect(at(150)).toBe(0);
    expect(at(123)).toBeGreaterThan(0.5);
    expect(at(123)).toBeLessThan(0.95);
    expect(at(133)).toBeLessThan(at(123));
    expect(houseHueWeight(0, 0, band.hue)).toBe(0);
  });

  it('round trips linear sRGB through OKLab and tones red and yellow independently', () => {
    const identity = { lightness: [0, 1] as [number, number], chroma: 1, gamma: 1 };
    for (const rgb of [
      [0, 0, 0],
      [1, 1, 1],
      [1, 0, 0],
      [1, 1, 0],
      [0.1, 0.4, 0.8],
    ] as [number, number, number][])
      toneHouseColour(rgb, identity).forEach((n, i) => expect(n).toBeCloseTo(rgb[i]!, 6));
    const tone = { lightness: [-0.08, 0.85] as [number, number], chroma: 0.6, gamma: 1 };
    for (const [rgb, expected] of [
      [
        [1, 0, 0],
        [0.3226905452, 0.0184456819, 0.0112349087],
      ],
      [
        [1, 1, 0],
        [0.4397655833, 0.4467652787, 0.0691557877],
      ],
    ] as [number[], number[]][])
      toneHouseColour(rgb as [number, number, number], tone).forEach((n, i) => expect(n).toBeCloseTo(expected[i]!, 8));
    expect(toneHouseColour([1, 0, 0], { lightness: [-1, 1], chroma: 0, gamma: 1 })).toEqual([0, 0, 0]);
  });

  it('keeps cutout opt-in and rejects ambiguous thresholds', () => {
    expect(parseVoxelProjectionManifest(manifest()).cutout).toBeUndefined();
    for (const cutout of [0.01, 0.5, 1])
      expect(parseVoxelProjectionManifest({ ...manifest(), cutout }).cutout).toBe(cutout);
    for (const cutout of [0, -1, 1.01, NaN, Infinity, null, true, '0.5'])
      expect(() => parseVoxelProjectionManifest({ ...manifest(), cutout })).toThrow('cutout');
  });
  it('merges only validated partial mesh fields over session settings without changing the input', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const input = { ...manifest(), smooth: { shape: 'imls', aoRays: 0, supersample: 1, groundOcclusion: 0, typo: 1 } };
    const parsed = parseVoxelProjectionManifest(input);
    expect(parsed.smooth).toEqual({ shape: 'imls', aoRays: 0 });
    expect(input.smooth).toHaveProperty('typo');
    const session = smoothVoxelOptions({ bandOut: 0.1, aoRays: 8 });
    expect(projectionSmoothVoxelOptions(session, parsed)).toEqual({ ...session, shape: 'imls', aoRays: 0 });
    expect(session.shape).toBe('occupancy');
    expect(warn).toHaveBeenCalledOnce();
  });
  it.each([null, [], 3, 'imls', { shape: 'other', bandIn: 0.5, aoRays: 257 }, { shape: false }])(
    'ignores a fully invalid smooth block %j with one warning and retains the pages',
    (smooth) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const parsed = parseVoxelProjectionManifest({ ...manifest(), smooth });
      expect(parsed.smooth).toBeUndefined();
      expect(parsed.parts.body).toBeDefined();
      expect(projectionSmoothVoxelOptions({ aoRays: 0 }, parsed)).toEqual(smoothVoxelOptions({ aoRays: 0 }));
      expect(warn).toHaveBeenCalledOnce();
    },
  );
  it('keeps absent and empty smooth blocks silent and preserves every session setting', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const original = manifest();
    expect(parseVoxelProjectionManifest(original)).toBe(original);
    for (const parsed of [original, parseVoxelProjectionManifest({ ...original, smooth: {} })]) {
      expect(parsed.smooth).toBeUndefined();
      expect(projectionSmoothVoxelOptions({ shape: 'imls', groundOcclusion: false }, parsed)).toEqual(
        smoothVoxelOptions({ shape: 'imls', groundOcclusion: false }),
      );
    }
    expect(warn).not.toHaveBeenCalled();
  });
  it('accepts civilian and turreted sets with out-of-rect pivots', () => {
    expect(parseVoxelProjectionManifest(manifest(), ['body', 'turret']).frames).toBe(16);
    const civilian = manifest(false);
    civilian.house = null;
    expect(parseVoxelProjectionManifest(civilian).house).toBeNull();
  });
  it('accepts turret-only manifests when requested and still requires body by default', () => {
    const spec = turretManifest();
    expect(parseVoxelProjectionManifest(spec, ['turret'])).toBe(spec);
    expect(parseVoxelProjectionManifest(spec, [])).toBe(spec);
    expect(() => parseVoxelProjectionManifest(spec)).toThrow('Missing projection part: body');
  });
  it('requires at least one known part even without requested parts', () => {
    const spec = { ...manifest(), parts: {} };
    expect(() => parseVoxelProjectionManifest(spec, [])).toThrow('Missing projection part');
    expect(() => parseVoxelProjectionManifest({ ...spec, parts: { barrel: manifest().parts.turret } }, [])).toThrow(
      'Unknown projection part: barrel',
    );
  });
  it.each([
    { type: 'NAFLAK:turret', required: ['turret'] },
    { type: 'HTNK', required: ['body'] },
    { type: 'HTNK:turret-extra', required: ['body'] },
  ])('requires the manifest parts implied by type $type', ({ type, required }) => {
    expect(manifestPartsFor(type)).toEqual(required);
  });
  it('rejects missing parts, incomplete/nonuniform facing sets, and duplicate bake IDs', () => {
    expect(() => parseVoxelProjectionManifest(manifest(false), ['body', 'turret'])).toThrow('Missing projection part');
    const missing = manifest();
    delete missing.parts.body;
    expect(() => parseVoxelProjectionManifest(missing)).toThrow('Missing projection part');
    const short = manifest();
    short.parts.body!.frames.pop();
    expect(() => parseVoxelProjectionManifest(short)).toThrow('Incomplete');
    const spacing = manifest();
    spacing.parts.body!.frames[1]!.facing = 8;
    expect(() => parseVoxelProjectionManifest(spacing)).toThrow('uniformly');
    const duplicates = manifest();
    duplicates.parts.body!.frames[1]!.k = 0;
    expect(() => parseVoxelProjectionManifest(duplicates)).toThrow('duplicate');
  });
  it('accepts a page exposure of 1 to 4 and leaves older manifests without one', () => {
    const spec = manifest();
    expect(parseVoxelProjectionManifest(spec).exposure).toBeUndefined();
    expect(parseVoxelProjectionManifest({ ...spec, exposure: 1.6 }).exposure).toBe(1.6);
    for (const exposure of [0.5, 4.5, NaN, '1.6', null])
      expect(() => parseVoxelProjectionManifest({ ...spec, exposure })).toThrow('exposure');
  });
  it('accepts baked page shading and rejects other shading values', () => {
    const spec = manifest();
    expect(parseVoxelProjectionManifest(spec).shading).toBeUndefined();
    expect(parseVoxelProjectionManifest({ ...spec, shading: 'baked' }).shading).toBe('baked');
    for (const shading of ['lit', 1, null])
      expect(() => parseVoxelProjectionManifest({ ...spec, shading })).toThrow('shading');
  });
  it('rejects invalid dimensions, geometry values and escaping asset paths', () => {
    const bad = manifest();
    bad.parts.body!.frames[0]!.rect = [319, 0, 16, 16];
    expect(() => parseVoxelProjectionManifest(bad)).toThrow('outside');
    bad.parts.body!.colour = '../secret.png';
    expect(() => parseVoxelProjectionManifest(bad)).toThrow('path');
    const nan = manifest();
    nan.jacobian[0][0] = NaN;
    expect(() => parseVoxelProjectionManifest(nan)).toThrow('Jacobian');
    expect(() => parseVoxelProjectionIndex({ version: 2, types: {} })).toThrow('version');
    expect(() => parseVoxelProjectionIndex({ version: 1, types: { HTNK: '/HTNK.json' } })).toThrow('path');
  });
  it('keeps default loading opt-in for both sandbox entry points', () => {
    expect(voxelLookParams(new URLSearchParams()).voxelProjection).toBeUndefined();
    expect(voxelLookParams(new URLSearchParams('vlook=remaster&vproj=vehicles-hd'))).toMatchObject({
      voxelLook: 'remaster',
      voxelProjection: '/vehicles-hd',
    });
  });
});

describe('projected materials and shader compilation', () => {
  it('carries manifest ground contact into placed, late-adopted and native-depth units', () => {
    const nodes = new AtmosphereNodes();
    const spec = { ...manifest(), contactAO: { transmission: 0.6, softness: 0.055, offset: 0.4 } };
    const make = (name: 'body' | 'turret') =>
      createVoxelProjectionPart(spec, name, nodes.own(new Texture()), nodes.own(new Texture()));
    const parts = buildVoxelGeometry(model, new Uint8Array(768), nodes);
    const placed = instantiateVoxel(parts, parts[0]!.material!, nodes);
    const scene = new Scene();
    scene.add(placed.root);
    setShadowGround(scene, () => 0);
    scene.updateMatrixWorld(true);
    const twin = placed.root.children.find((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh)!;
    expect(twin.ao).toBeUndefined();
    expect(
      projectVoxelMaterials(
        parts,
        new Uint8Array(768),
        { manifest: spec, parts: { body: make('body'), turret: make('turret') } },
        nodes,
      ),
    ).toBe(true);
    placed.root.replacePartMaterials(parts.map((p) => p.material!));
    updateVoxelNativeDepth(placed, new Vector3());
    scene.updateMatrixWorld(true);
    expect(twin.ao).toEqual(spec.contactAO);
    expect(placed.root.children.filter((o) => o instanceof VoxelShadowMesh && o.visible)).toHaveLength(1);
    parts.forEach((p) => p.geometry.dispose());
    nodes.dispose();
  });

  it('assigns a turret-only atlas material to both turret and barrel geometry', () => {
    const nodes = new AtmosphereNodes();
    const spec = turretManifest();
    const turret = createVoxelProjectionPart(spec, 'turret', nodes.own(new Texture()), nodes.own(new Texture()));
    const palette = new Uint8Array(768);
    const parts = buildVoxelGeometry(turretModel, palette, nodes);
    expect(parts.map(({ role }) => role)).toEqual(['turret', 'barrel']);
    expect(projectionParts(parts)).toEqual(['turret']);
    expect(projectVoxelMaterials(parts, palette, { manifest: spec, parts: { turret } }, nodes)).toBe(true);
    const material = voxelProjectedMaterialFor(palette, turret, nodes);
    for (const part of parts) expect(part.material).toBe(material);
    expect(material.depthNode).toBeTruthy();
    nodes.dispose();
  });
  it('caches per palette and projection part/context, with turret and barrel sharing one material', () => {
    const nodes = new AtmosphereNodes(),
      other = new AtmosphereNodes();
    const spec = manifest();
    const make = (name: 'body' | 'turret') =>
      createVoxelProjectionPart(spec, name, nodes.own(new Texture()), nodes.own(new Texture()));
    const body = make('body'),
      turret = make('turret');
    const palette = new Uint8Array(768),
      palette2 = new Uint8Array(768);
    const material = voxelProjectedMaterialFor(palette, body, nodes);
    const dispose = vi.spyOn(material, 'dispose'),
      disposeTexture = vi.spyOn(body.colour, 'dispose');
    expect(voxelProjectedMaterialFor(palette, body, nodes)).toBe(material);
    expect(voxelProjectedMaterialFor(palette2, body, nodes)).not.toBe(material);
    expect(voxelProjectedMaterialFor(palette, turret, nodes)).not.toBe(material);
    expect(voxelProjectedMaterialFor(palette, body, other)).not.toBe(material);
    expect(voxelMaterialFor(palette, nodes)).not.toBe(material);
    const parts = buildVoxelGeometry(model, palette, nodes);
    expect(projectVoxelMaterials(parts, palette, { manifest: spec, parts: { body, turret } }, nodes)).toBe(true);
    expect(parts[1]!.material).toBe(parts[2]!.material);
    expect(parts[0]!.material).toBe(material);
    const original = parts.map((p) => p.material);
    expect(projectVoxelMaterials(parts, palette, { manifest: spec, parts: { body } }, nodes)).toBe(false);
    expect(parts.map((p) => p.material)).toEqual(original);
    voxelProjectionFor(nodes).strength.value = 0;
    expect(voxelProjectionFor(other).strength.value).toBe(1);
    expect(voxelProjectionFor(other).blend.value).toBe(1);
    expect(voxelProjectionFor(other).relight.value).toBe(0);
    // Form light defaults are per atmosphere context too (formShade/formAO/spec/contrast, see VoxelProjectionState).
    voxelProjectionFor(nodes).formShade.value = 0;
    expect(voxelProjectionFor(other).formShade.value).toBe(0.7);
    expect(voxelProjectionFor(other).formAO.value).toBe(0.25);
    expect(voxelProjectionFor(other).spec.value).toBe(0.5);
    expect(voxelProjectionFor(other).contrast.value).toBe(1.15);
    nodes.dispose();
    nodes.dispose();
    other.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    expect(disposeTexture).toHaveBeenCalledOnce();
  });
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('generates shaders without a browser/device: WebGL=%s smooth=%s', (forceWebGL, smooth) => {
    const nodes = new AtmosphereNodes();
    const spec = manifest();
    const texture = () => {
      const atlas = nodes.own(new DataTexture(new Uint8Array(320 * 32 * 4), 320, 32));
      atlas.magFilter = LinearFilter;
      atlas.minFilter = LinearMipmapLinearFilter;
      atlas.generateMipmaps = true;
      return atlas;
    };
    const body = createVoxelProjectionPart(spec, 'body', texture(), texture());
    const material = voxelProjectedMaterialFor(new Uint8Array(768), body, nodes);
    const parts = smooth
      ? buildSmoothVoxelGeometry(model, null, nodes, { aoRays: 0, supersample: 2 })
      : buildVoxelGeometry(model, null, nodes);
    parts[0]!.material = material;
    const unit = instantiateVoxel([parts[0]!], material);
    const mesh = unit.root.children.find((o) => o instanceof Mesh && o.material === material) as Mesh;
    const canvas = {
      width: 64,
      height: 64,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
    };
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement, forceWebGL });
    vi.spyOn(renderer, 'hasFeature').mockReturnValue(false);
    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    builder.scene = new Scene();
    builder.camera = new PerspectiveCamera();
    builder.lightsNode = lights([new DirectionalLight(), new HemisphereLight()]);
    // What the renderer does before it draws the mesh (Object3D.onBeforeRender): the part's atlases are in the slots.
    bindSlots(material);
    builder.build();
    expect(builder.fragmentShader).not.toMatch(/\b(?:NaN|undefined)\b/);
    expect(builder.fragmentShader).toMatch(/atan/);
    // Frame tables are texel loads of their own texture; each atlas must be read exactly twice.
    for (const atlas of [body.colour, body.paint]) {
      const entry = builder.uniforms.fragment.find((u) => (u.node as unknown as { value: unknown }).value === atlas);
      expect(entry).toBeDefined();
      const reads = new RegExp(
        `\\b(?:texture|textureLod|textureGrad|textureLoad|textureSample(?:Level|Bias|Grad)?)\\(\\s*${entry!.name}\\b`,
        'g',
      );
      expect(builder.fragmentShader.match(reads)).toHaveLength(2);
    }
    expect(material.depthNode).toBeTruthy();
    nodes.dispose();
  });
  /** WebGPU (WGSL) or WebGL2 (GLSL) shaders of a projected body part and of its water reflection twin. */
  const shaders = (
    spec: VoxelProjectionManifest,
    forceWebGL = false,
    turret = false,
    variant: 'main' | 'native' | 'opacity' = 'main',
  ) => {
    const nodes = new AtmosphereNodes();
    const size = spec.parts.body!.size;
    const texture = () => nodes.own(new DataTexture(new Uint8Array(size[0] * size[1] * 4), size[0], size[1]));
    const shadow = spec.parts[turret ? 'turret' : 'body']?.shadow
      ? nodes.own(new DataArrayTexture(new Uint8Array(size[0] * size[1] * 8).fill(255), size[0], size[1], 8))
      : undefined;
    if (shadow) {
      shadow.format = RedFormat;
      shadow.magFilter = LinearFilter;
      shadow.minFilter = LinearMipmapLinearFilter;
      shadow.generateMipmaps = true;
    }
    const part = createVoxelProjectionPart(spec, turret ? 'turret' : 'body', texture(), texture(), shadow);
    const material = voxelProjectedMaterialFor(new Uint8Array(768), part, nodes);
    const parts = buildVoxelGeometry(model, null, nodes);
    parts[0]!.material = material;
    const unit = instantiateVoxel([parts[0]!], material, nodes);
    const mesh = unit.root.children.find((o) => o instanceof Mesh && o.material === material) as Mesh;
    const twin = unit.root.children.find((o) => o instanceof Mesh && o.name === 'voxel-reflection') as Mesh;
    if (variant === 'native') updateVoxelNativeDepth(unit, unit.root.position);
    if (variant === 'opacity') unit.root.setOpacity(0.5);
    const canvas = {
      width: 64,
      height: 64,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
    };
    const build = (object: Mesh) => {
      bindSlots(material);
      const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement, forceWebGL });
      vi.spyOn(renderer, 'hasFeature').mockReturnValue(false);
      const builder = renderer.backend.createNodeBuilder(object, renderer);
      builder.scene = new Scene();
      builder.camera = new PerspectiveCamera();
      builder.lightsNode = lights([new DirectionalLight(), new HemisphereLight()]);
      builder.build();
      const array = builder.uniforms.fragment.find(
        (entry) => (entry.node as unknown as { value: DataArrayTexture }).value?.isDataArrayTexture,
      );
      expect(array).toBeDefined();
      const reads = new RegExp(`\\b(?:texture|textureLod|textureSampleBias)\\(\\s*${array!.name}\\b`, 'g');
      const shadowSamples = builder.fragmentShader.match(reads)?.length ?? 0;
      const textureCount = builder
        .getBindings()
        .flatMap((group) =>
          group.bindings.filter((binding) => (binding as unknown as { isSampledTexture: boolean }).isSampledTexture),
        ).length;
      return {
        vertex: builder.vertexShader as string,
        fragment: builder.fragmentShader as string,
        shadowSamples,
        textureCount,
      };
    };
    const out = { main: build(mesh), reflection: build(twin), part };
    unit.root.disposeOpacityMaterials();
    nodes.dispose();
    return out;
  };

  it.each([false, true])('samples the array four times with per-object yaw in both passes: WebGL=%s', (webgl) => {
    const spec = manifest();
    spec.parts.body!.shadow = { layers: Array(8).fill('factor.png') };
    const enabled = shaders(spec, webgl),
      legacy = shaders(manifest(), webgl);
    for (const pass of ['main', 'reflection'] as const) {
      const shader = enabled[pass].fragment;
      expect(shader).toBe(legacy[pass].fragment);
      expect(shader).toContain('voxelRelativeYaw');
      expect(shader).toMatch(webgl ? /sampler2DArray/ : /texture_2d_array/);
      expect(enabled[pass].shadowSamples).toBe(4);
      expect(enabled[pass].textureCount).toBeLessThanOrEqual(16);
      expect(shader).not.toMatch(/\b(?:NaN|undefined)\b/);
    }
  });
  it.each(['native', 'opacity'] as const)('retains yaw and the array binding in %s variants', (variant) => {
    const spec = manifest();
    spec.parts.body!.shadow = { layers: Array(8).fill('factor.png') };
    const graph = shaders(spec, false, false, variant);
    for (const pass of ['main', 'reflection'] as const) {
      expect(graph[pass].fragment).toContain('voxelRelativeYaw');
      expect(graph[pass].shadowSamples).toBe(4);
      expect(graph[pass].textureCount).toBeLessThanOrEqual(16);
    }
  });
  it('keeps the page exposure in a slot: 1 for pages stored without headroom', () => {
    const exposed = shaders({ ...manifest(), exposure: 1.625 });
    const plain = shaders(manifest());
    const inputs = new VoxelProjectionInputs();
    inputs.bind(exposed.part);
    expect(inputs.exposure.value).toBe(1.625);
    inputs.bind(plain.part);
    expect(inputs.exposure.value).toBe(1);
    // 1.625 is exact in binary and appears nowhere else in the projected material: the number is not shader text.
    expect(exposed.main.fragment).not.toContain('1.625');
    expect(exposed.main.fragment).toBe(plain.main.fragment);
    expect(exposed.main.fragment).not.toMatch(/\b(?:NaN|undefined)\b/);
  });

  it.each([false, true])('binds tone per part and shares main/reflection shaders: WebGL=%s', (webgl) => {
    const tone = { lightness: [-0.08, 0.85] as [number, number], chroma: 0.6, gamma: 1.25 };
    const toned = shaders({ ...manifest(), house: { first: 16, count: 16, tone } }, webgl);
    const plain = shaders(manifest(), webgl);
    const inputs = new VoxelProjectionInputs();
    inputs.bind(toned.part);
    expect(inputs.toneEnabled.value).toBe(1);
    expect(inputs.toneLightness.value.toArray()).toEqual([...tone.lightness, 1]);
    expect(inputs.toneChroma.value.toArray()).toEqual([0.6, 0]);
    expect(inputs.toneGamma.value).toBe(1.25);
    expect(inputs.toneHue.value.toArray()).toEqual([0, Math.PI / 2, 0, 1]);
    const banded = shaders(
      { ...manifest(), house: { first: 16, count: 16, tone: { ...tone, hue: [90, 45, -30, 0.9] } } },
      webgl,
    );
    inputs.bind(banded.part);
    inputs.toneHue.value
      .toArray()
      .forEach((n, i) => expect(n).toBeCloseTo([Math.PI / 2, Math.PI / 4, -Math.PI / 6, 0.9][i]!, 12));
    expect(banded.main.fragment).toBe(toned.main.fragment);
    inputs.bind(plain.part);
    expect(inputs.toneEnabled.value).toBe(0);
    expect(inputs.toneLightness.value.toArray()).toEqual([0, 1, 1]);
    expect(inputs.toneChroma.value.toArray()).toEqual([1, 0]);
    const extended = shaders(
      {
        ...manifest(),
        house: { first: 16, count: 16, tone: { lightness: [0, 0.93, 1.64], chroma: [0.35, 0.57], gamma: 0.7 } },
      },
      webgl,
    );
    inputs.bind(extended.part);
    expect(inputs.toneLightness.value.toArray()).toEqual([0, 0.93, 1.64]);
    expect(inputs.toneChroma.value.toArray()).toEqual([0.35, 0.57]);
    expect(extended.main.fragment).toBe(plain.main.fragment);
    inputs.bind(plain.part);
    expect(inputs.toneGamma.value).toBe(1);
    for (const pass of ['main', 'reflection'] as const) {
      expect(toned[pass].fragment).toBe(plain[pass].fragment);
      expect(toned[pass].textureCount).toBe(plain[pass].textureCount);
      expect(toned[pass].fragment).not.toMatch(/\b(?:NaN|undefined)\b/);
    }
  });

  it('binds baked page shading as a slot value, not shader text', () => {
    const baked = shaders({ ...manifest(), shading: 'baked' });
    const plain = shaders(manifest());
    const inputs = new VoxelProjectionInputs();
    inputs.bind(baked.part);
    expect(inputs.baked.value).toBe(1);
    inputs.bind(plain.part);
    expect(inputs.baked.value).toBe(0);
    expect(baked.main.fragment).toBe(plain.main.fragment);
  });

  it.each([false, true])('discards cutout coverage in main/depth and water shaders: WebGL=%s', (webgl) => {
    const cut = shaders({ ...manifest(), cutout: 0.625 }, webgl);
    const legacy = shaders(manifest(), webgl);
    const inputs = new VoxelProjectionInputs();
    inputs.bind(cut.part);
    expect(inputs.cutout.value).toBe(0.625);
    inputs.bind(legacy.part);
    expect(inputs.cutout.value).toBe(0);
    expect(cut.main.fragment).toMatch(/(?:gl_FragDepth|frag_depth)/);
    for (const pass of ['main', 'reflection'] as const) {
      expect(cut[pass].fragment).toContain('discard');
      expect(cut[pass].fragment).toBe(legacy[pass].fragment);
    }
  });

  /** A second manifest with the numbers of a real library type: another Jacobian, atlas sizes and an exposure. */
  const otherManifest = (): VoxelProjectionManifest => {
    const part = (name: string, width: number, height: number) => ({
      colour: `X_${name}.png`,
      paint: `X_${name}_paint.png`,
      size: [width, height] as [number, number],
      frames: Array.from({ length: 16 }, (_, i) => ({
        k: i * 2,
        facing: i * 16,
        pivot: [i * 50 + 17.25, 61.5] as [number, number],
        rect: [i * 50 + 2, 3, 44, 97] as [number, number, number, number],
      })),
    });
    return {
      ...manifest(),
      type: 'AEGIS',
      scale: 0.7709090909090909,
      jacobian: [
        [92.5090909090909, 0, -92.5090909090909],
        [46.25454545454545, -113.30003112727272, 46.25454545454545],
      ],
      exposure: 1.6,
      parts: { body: part('body', 832, 1090), turret: part('turret', 960, 1214) },
    };
  };

  it.each([false, true])('generates one shader for every part, whatever its numbers: WebGL=%s', (forceWebGL) => {
    // The library's 92 types each have their own Jacobian and atlas size; two thirds an exposure. As shader text
    // those gave every type its own shader module and render pipeline, compiled when its first unit was drawn.
    const first = shaders(manifest(), forceWebGL);
    const second = shaders(otherManifest(), forceWebGL);
    const turret = shaders(otherManifest(), forceWebGL, true);
    for (const pass of ['main', 'reflection'] as const) {
      expect(second[pass].vertex).toBe(first[pass].vertex);
      expect(second[pass].fragment).toBe(first[pass].fragment);
      expect(turret[pass].fragment).toBe(first[pass].fragment);
    }
    // The numbers are where the shader reads them from once the part is bound.
    const inputs = new VoxelProjectionInputs();
    inputs.bind(second.part);
    expect((inputs.jacobianX.value as Vector3).toArray()).toEqual([92.5090909090909, 0, -92.5090909090909]);
    expect((inputs.jacobianY.value as Vector3).toArray()).toEqual([
      46.25454545454545, -113.30003112727272, 46.25454545454545,
    ]);
    expect(inputs.atlasSize.value).toMatchObject({ x: 832, y: 1090 });
    expect(inputs.exposure.value).toBe(1.6);
    expect(inputs.frameCount.value).toBe(16);
    expect(inputs.facingStep.value).toBe(16);
    expect(inputs.frameAngle.value).toBeCloseTo(Math.PI / 8, 12);
    expect(inputs.colour.value).toBe(second.part.colour);
    expect(inputs.paint.value).toBe(second.part.paint);
    expect(inputs.frameTable.value).toBe(second.part.frameTable);
    const table = second.part.frameTable.image as unknown as { data: Float32Array; width: number; height: number };
    expect([table.width, table.height]).toEqual([PROJECTION_TABLE_FRAMES, 2]);
    expect([...table.data.subarray(3 * 4, 3 * 4 + 2)]).toEqual([167.25, 61.5]);
    expect([...table.data.subarray((PROJECTION_TABLE_FRAMES + 3) * 4, (PROJECTION_TABLE_FRAMES + 3) * 4 + 4)]).toEqual([
      152, 3, 44, 97,
    ]);
  });

  it('keeps a part without house paint apart from one with it (the only structural difference)', () => {
    const house = shaders(manifest());
    const plain = shaders({ ...manifest(), house: null });
    expect(plain.main.fragment).not.toBe(house.main.fragment);
  });

  it('draws every palette and every part with clones of one shader graph, each bound to its own data', () => {
    const nodes = new AtmosphereNodes();
    const texture = () => nodes.own(new DataTexture(new Uint8Array(4), 1, 1));
    const a = createVoxelProjectionPart(manifest(), 'body', texture(), texture());
    const b = createVoxelProjectionPart(otherManifest(), 'turret', texture(), texture());
    const red = new Uint8Array(768).fill(1);
    const blue = new Uint8Array(768).fill(2);
    const materials = [
      voxelProjectedMaterialFor(red, a, nodes),
      voxelProjectedMaterialFor(blue, a, nodes),
      voxelProjectedMaterialFor(red, b, nodes),
    ];
    // three keys a built shader by the material's node graph (customProgramCacheKey: the node instances) and its
    // state: clones of one prototype share both, so a new palette or part builds no shader and no pipeline.
    const key = (material: (typeof materials)[number]) => [
      material.customProgramCacheKey(),
      material.transparent,
      material.depthWrite,
      material.side,
      material.name,
    ];
    for (const material of materials.slice(1)) {
      expect(material).not.toBe(materials[0]);
      expect(key(material)).toEqual(key(materials[0]!));
      expect(material.colorNode).toBe(materials[0]!.colorNode);
      expect(material.emissiveNode).toBe(materials[0]!.emissiveNode);
    }
    expect(materials.every(hasSlotBinder)).toBe(true);
    // The plain palette material and the remaster material are graphs of their own, shared the same way.
    for (const make of [voxelMaterialFor, voxelPbrMaterialFor]) {
      const first = make(red, nodes);
      const second = make(blue, nodes);
      expect(second).not.toBe(first);
      expect(key(second)).toEqual(key(first));
      expect(key(first)[0]).not.toBe(key(materials[0]!)[0]);
    }
    // Binding is what tells the objects apart: build the shader once and watch the slots it reads.
    const parts = buildVoxelGeometry(model, null, nodes);
    const unit = instantiateVoxel([{ ...parts[0]!, material: materials[0]! }], materials[0]!, nodes);
    const mesh = unit.root.partMeshes[0]!;
    const canvas = {
      width: 64,
      height: 64,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
    };
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement });
    vi.spyOn(renderer, 'hasFeature').mockReturnValue(false);
    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    builder.scene = new Scene();
    builder.camera = new PerspectiveCamera();
    builder.lightsNode = lights([new DirectionalLight(), new HemisphereLight()]);
    const draw = (material: (typeof materials)[number]) =>
      // The renderer calls the mesh's onBeforeRender with the material it is about to draw.
      (mesh.onBeforeRender as unknown as (...args: unknown[]) => void).call(mesh, null, null, null, null, material);
    draw(materials[0]!);
    builder.build();
    const textures = () =>
      builder.uniforms.fragment
        .map((entry) => (entry.node as unknown as { value: unknown }).value)
        .filter((value) => (value as { isTexture?: boolean })?.isTexture);
    expect(textures()).toEqual(expect.arrayContaining([a.colour, a.paint, a.frameTable]));
    const lookups = (list: unknown[]) =>
      list.filter((value) => (value as DataTexture).isDataTexture && (value as DataTexture).image.width === 256);
    const redLookup = lookups(textures());
    expect(redLookup).toHaveLength(1);
    draw(materials[2]!);
    expect(textures()).toEqual(expect.arrayContaining([b.colour, b.paint, b.frameTable]));
    expect(textures()).not.toContain(a.colour);
    expect(lookups(textures())).toEqual(redLookup);
    draw(materials[1]!);
    expect(textures()).toEqual(expect.arrayContaining([a.colour, a.paint, a.frameTable]));
    expect(lookups(textures())).toHaveLength(1);
    expect(lookups(textures())).not.toEqual(redLookup);
    // A unit's translucent and native-depth variants are clones of its material: same graph, same data.
    updateVoxelNativeDepth(unit, unit.root.position);
    unit.root.setOpacity(0.5);
    const variant = mesh.material as (typeof materials)[number];
    expect(variant).not.toBe(materials[0]);
    expect(variant.colorNode).toBe(materials[0]!.colorNode);
    draw(materials[2]!);
    draw(variant);
    expect(textures()).toEqual(expect.arrayContaining([a.colour, a.paint, a.frameTable]));
    // The water twin mirrors its source part: it binds that part's data, and its material is one for all parts.
    const twin = unit.root.children.find((o) => o instanceof Mesh && o.name === 'voxel-reflection') as Mesh;
    const other = instantiateVoxel([{ ...parts[0]!, material: materials[2]! }], materials[2]!, nodes);
    // Units give their materials the depth node; it is the same node, so the clones still share their graph.
    expect(materials[2]!.depthNode).toBeTruthy();
    expect(materials[2]!.depthNode).toBe(materials[0]!.depthNode);
    expect(key(materials[2]!)).toEqual(key(materials[0]!));
    const otherTwin = other.root.children.find((o) => o instanceof Mesh && o.name === 'voxel-reflection') as Mesh;
    expect(otherTwin.material).toBe(twin.material);
    (otherTwin.onBeforeRender as unknown as () => void)();
    expect(textures()).toEqual(expect.arrayContaining([b.colour, b.paint, b.frameTable]));
    (twin.onBeforeRender as unknown as () => void)();
    expect(textures()).toEqual(expect.arrayContaining([a.colour, a.paint, a.frameTable]));
    unit.root.disposeOpacityMaterials();
    nodes.dispose();
  });
});

describe('voxel reflection source colour', () => {
  it('attenuates ambient albedo without a brightening water tint', () => {
    expect(VOXEL_REFLECTION_AMBIENT).toBeGreaterThanOrEqual(0.45);
    expect(VOXEL_REFLECTION_AMBIENT).toBeLessThanOrEqual(0.6);
    expect(VOXEL_REFLECTION_TINT.every((channel) => channel > 0 && channel <= 1)).toBe(true);
    expect(VOXEL_REFLECTION_TINT[0]).toBeLessThan(VOXEL_REFLECTION_TINT[2]);
  });

  it.each([
    [false, 'engine', 'physical'],
    [true, 'engine', 'physical'],
    [false, 'engine-vpl', 'physical'],
    [true, 'engine-vpl', 'physical'],
    [false, 'remaster', 'physical'],
    [true, 'remaster', 'physical'],
    [false, 'projected', 'physical'],
    [true, 'projected', 'physical'],
    [false, 'projected', 'native-ground'],
    [true, 'projected', 'native-ground'],
    [false, 'projected', 'chrono'],
    [true, 'projected', 'chrono'],
  ] as const)('builds %s WebGL %s %s source colour without the flattened normal matrix', (forceWebGL, look, pass) => {
    const nodes = new AtmosphereNodes();
    const spec = manifest();
    const atlas = () => nodes.own(new DataTexture(new Uint8Array(320 * 32 * 4), 320, 32));
    const projection = createVoxelProjectionPart(spec, 'body', atlas(), atlas());
    const palette = new Uint8Array(768);
    if (look === 'engine-vpl') {
      voxelLightingFor(nodes).loaded = { table: new Uint8Array(256 * 32), sections: 32 };
    }
    const source =
      look === 'projected'
        ? voxelProjectedMaterialFor(palette, projection, nodes)
        : look === 'remaster'
          ? voxelPbrMaterialFor(palette, nodes)
          : voxelMaterialFor(palette, nodes);
    const geometry =
      look === 'remaster'
        ? buildSmoothVoxelGeometry(model, palette, nodes, { aoRays: 0, supersample: 2 })[0]!.geometry
        : buildVoxelGeometry(model, palette, nodes)[0]!.geometry;
    const original = uniform(
      worldMatrix(53)
        .scale(new Vector3(2, 0.8, 1.3))
        .setPosition(20, 0.4, 30),
    );
    const unit = instantiateVoxel([{ role: 'body', geometry, turretOffset: 0 }], source, nodes);
    if (pass !== 'physical') updateVoxelNativeDepth(unit, unit.root.position);
    if (pass === 'chrono') unit.root.setOpacity(0.5);
    const current = unit.root.partMeshes[0]!.material as typeof source;
    if (pass !== 'physical') expect(current).not.toBe(source);
    const material = nodes.own(new MeshBasicNodeMaterial());
    material.colorNode = voxelReflectionColour(current, original);
    // The water twin binds the part it mirrors before it is drawn (VoxelSurfaceMesh.onBeforeRender).
    bindSlots(current);
    // Reflection ripple is allowed to change positionLocal. Atlas coordinates must still read positionGeometry.
    material.positionNode = positionGeometry.add(vec3(0.1, 0, -0.1));
    const mesh = new Mesh(geometry, material);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.makeScale(1, 0, 1);
    mesh.updateMatrixWorld(true);
    const renderer = new WebGPURenderer({
      canvas: {
        width: 64,
        height: 64,
        style: {},
        addEventListener() {},
        removeEventListener() {},
        setAttribute() {},
      } as unknown as HTMLCanvasElement,
      forceWebGL,
    });
    vi.spyOn(renderer, 'hasFeature').mockReturnValue(false);
    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    builder.scene = new Scene();
    builder.camera = new PerspectiveCamera();
    builder.build();
    const shader = `${builder.vertexShader}\n${builder.fragmentShader}`;
    expect(shader).not.toMatch(/\b(?:NaN|undefined|modelNormalMatrix|normalMatrix)\b/);
    expect(shader).toContain('voxelReflectionSourceNormal');
    const uniforms = [...builder.uniforms.vertex, ...builder.uniforms.fragment];
    expect(uniforms.some((entry) => (entry.node as unknown as { value: unknown }).value === original.value)).toBe(true);
    if (look === 'remaster') {
      const values = uniforms.map((entry) => (entry.node as unknown as { value: unknown }).value);
      expect(values).toContain(voxelPbrFor(nodes).reflectionSky.value);
      expect(values).toContain(voxelPbrFor(nodes).reflectionGround.value);
      // voxelFill includes direct flat-ground sun. A physical reflection may read only actual hemisphere light.
      expect(values).not.toContain(voxelLightingFor(nodes).voxelFill.value);
    }
    if (look === 'projected') {
      expect(builder.fragmentShader).toMatch(/atan/);
      for (const texture of [projection.colour, projection.paint]) {
        const entry = builder.uniforms.fragment.find(
          (u) => (u.node as unknown as { value: unknown }).value === texture,
        );
        expect(entry).toBeDefined();
        const reads = new RegExp(
          `\\b(?:texture|textureLod|textureGrad|textureLoad|textureSample(?:Level|Bias|Grad)?)\\(\\s*${entry!.name}\\b`,
          'g',
        );
        expect(builder.fragmentShader.match(reads)).toHaveLength(2);
      }
      // The remapped palette lookup remains alongside both atlases; paint never falls back to a flat hull tint.
      expect(
        builder.uniforms.fragment.some((entry) => {
          const texture = (entry.node as unknown as { value: DataTexture }).value;
          return texture?.isDataTexture && texture.image.width === 256;
        }),
      ).toBe(true);
    }
    unit.root.disposeOpacityMaterials();
    geometry.dispose();
    nodes.dispose();
  });
});

function mockAssets(
  options: {
    indexMissing?: boolean;
    singleChannelPaint?: boolean;
    missingPaint?: boolean;
    spec?: VoxelProjectionManifest;
    missingShadow?: string;
    wrongShadow?: boolean;
  } = {},
) {
  const spec = options.spec ?? manifest();
  const bitmaps: { width: number; height: number; close: ReturnType<typeof vi.fn> }[] = [];
  const fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('index.json'))
      return new Response(
        JSON.stringify({
          version: 1,
          types: { [spec.type]: 'model.json' },
          singleChannelPaint: options.singleChannelPaint,
        }),
        {
          status: options.indexMissing ? 404 : 200,
        },
      );
    if (url.endsWith('model.json')) return new Response(JSON.stringify(spec));
    return new Response(url, {
      status:
        (options.missingPaint && url.endsWith('_paint.png')) || url.endsWith(options.missingShadow ?? '__missing__')
          ? 404
          : 200,
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (blob: Blob) => {
      const url = await blob.text();
      const bitmap = { width: options.wrongShadow && url.includes('shadow_') ? 1 : 320, height: 32, close: vi.fn() };
      bitmaps.push(bitmap);
      return bitmap;
    }),
  );
  return { fetchMock, bitmaps };
}

describe('projection loading and disposal', () => {
  it.each([false, true])('uses R8 only for opt-in assets without encoded house ramps (house=%s)', async (hasHouse) => {
    const spec = manifest(false);
    if (!hasHouse) spec.house = null;
    const { bitmaps } = mockAssets({ spec, singleChannelPaint: true });
    const nodes = new AtmosphereNodes();
    const asset = await voxelProjectionLibrary('/assets', nodes).loadType('HTNK');
    const paint = asset!.parts.body!.paint;
    expect(paint.format).toBe(hasHouse ? RGBAFormat : RedFormat);
    // After its upload (onUpdate) a page keeps only its size: its bitmap is closed, the others wait for theirs.
    paint.onUpdate?.(paint);
    expect(bitmaps.filter((bitmap) => bitmap.close.mock.calls.length === 1)).toHaveLength(1);
    expect(paint.image.width).toBe(320);
    expect(paint.onUpdate).toBeNull();
    nodes.dispose();
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
  });

  function shadowSpec() {
    const spec = manifest();
    spec.parts.body!.shadow = { layers: Array.from({ length: 8 }, (_, i) => `shadow_${i}.png`) };
    return spec;
  }
  function pixelCanvas() {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(
          readonly width: number,
          readonly height: number,
        ) {}
        getContext() {
          return {
            clearRect() {},
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4).fill(128) }),
          };
        }
      },
    );
  }
  it('loads eight layers atomically into one mipmapped array, closes decodes, and restores white on a legacy bind', async () => {
    const { fetchMock, bitmaps } = mockAssets({ spec: shadowSpec() });
    pixelCanvas();
    const nodes = new AtmosphereNodes();
    const asset = await voxelProjectionLibrary('/assets', nodes).loadType('HTNK');
    expect(asset).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(14);
    const part = asset!.parts.body!;
    expect(part.shadow).toBeInstanceOf(DataArrayTexture);
    expect(part.shadow!.image.depth).toBe(8);
    expect(part.shadow!.image.data![0]).toBe(128);
    expect(part.shadow!.generateMipmaps).toBe(true);
    expect(part.shadow!.flipY).toBe(false);
    expect(bitmaps.filter((b) => b.close.mock.calls.length === 1)).toHaveLength(8);
    const inputs = new VoxelProjectionInputs();
    inputs.bind(part);
    expect(inputs.shadow.value).toBe(part.shadow);
    const old = createVoxelProjectionPart(manifest(), 'body', new Texture(), new Texture());
    inputs.bind(old);
    expect(inputs.shadow.value.image.data.every((v: number) => v === 255)).toBe(true);
    const dispose = vi.spyOn(part.shadow!, 'dispose');
    nodes.dispose();
    nodes.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
    old.frameTable.dispose();
  });
  it.each([{ missingShadow: 'shadow_3.png' }, { wrongShadow: true }])(
    'rejects a failed or mismatched layer without publishing a partial set: %j',
    async (options) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { bitmaps } = mockAssets({ spec: shadowSpec(), ...options });
      pixelCanvas();
      const nodes = new AtmosphereNodes(),
        library = voxelProjectionLibrary('/assets', nodes);
      expect(await library.loadType('HTNK')).toBeNull();
      expect(library.get('HTNK')).toBeNull();
      for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
      nodes.dispose();
    },
  );
  it('cancels an eight-layer decode without reviving or retaining any bitmap', async () => {
    mockAssets({ spec: shadowSpec() });
    pixelCanvas();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bitmaps: { close: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        await gate;
        const bitmap = { width: 320, height: 32, close: vi.fn() };
        bitmaps.push(bitmap);
        return bitmap;
      }),
    );
    const nodes = new AtmosphereNodes(),
      library = voxelProjectionLibrary('/assets', nodes);
    const loading = library.loadType('HTNK');
    await vi.waitFor(() => expect(createImageBitmap).toHaveBeenCalledTimes(12));
    nodes.dispose();
    release();
    expect(await loading).toBeNull();
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
  });
  it('fetches the index/type once, shares textures and disposes bitmaps with the atmosphere', async () => {
    const { fetchMock, bitmaps } = mockAssets();
    const nodes = new AtmosphereNodes();
    const library = voxelProjectionLibrary('/vehicles-hd', nodes);
    expect(voxelProjectionLibrary('/vehicles-hd/', nodes)).toBe(library);
    const [a, b] = await Promise.all([library.loadType('HTNK'), library.loadType('HTNK')]);
    expect(a).toBe(b);
    expect(a).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const body = a!.parts.body!;
    expect(body.colour.flipY).toBe(false);
    expect(body.colour.generateMipmaps).toBe(true);
    const dispose = vi.spyOn(body.colour, 'dispose');
    nodes.dispose();
    nodes.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
    expect(await library.loadType('HTNK')).toBeNull();
  });
  it("loads turret-only assets while checking each caller's required parts", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchMock, bitmaps } = mockAssets({ spec: turretManifest() });
    const nodes = new AtmosphereNodes();
    const library = voxelProjectionLibrary('/vehicles-hd', nodes);
    const asset = await library.loadType('X:turret', ['turret']);
    expect(asset).not.toBeNull();
    expect(asset!.parts.body).toBeUndefined();
    expect(asset!.parts.turret).toBeDefined();
    expect(library.get('X:turret', ['turret'])).toBe(asset);
    expect(library.get('X:turret', ['body'])).toBeNull();
    expect(await library.loadType('X:turret', ['body'])).toBeNull();
    expect(await library.loadType('X:turret', ['turret'])).toBe(asset);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledOnce();
    nodes.dispose();
    expect(bitmaps).toHaveLength(2);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
  });
  it('rejects a vehicle manifest without body even when the caller only requests turret', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchMock, bitmaps } = mockAssets({ spec: turretManifest('HTNK') });
    const nodes = new AtmosphereNodes();
    const library = voxelProjectionLibrary('/vehicles-hd', nodes);
    expect(await library.loadType('HTNK', ['turret'])).toBeNull();
    expect(library.get('HTNK', ['turret'])).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bitmaps).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Missing projection part: body'));
    nodes.dispose();
  });
  it('warns once for an absent index or type and preserves fallback materials', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockAssets({ indexMissing: true });
    const nodes = new AtmosphereNodes(),
      library = voxelProjectionLibrary('/missing', nodes);
    await Promise.all([library.loadType('HTNK'), library.loadType('CAR')]);
    await library.loadType('HTNK');
    expect(warn).toHaveBeenCalledTimes(1);
    nodes.dispose();
    mockAssets();
    warn.mockClear();
    const next = new AtmosphereNodes(),
      absent = voxelProjectionLibrary('/assets', next);
    await absent.loadType('CAR');
    await absent.loadType('CAR');
    expect(warn).toHaveBeenCalledTimes(1);
    next.dispose();
  });
  it('rejects partial atlases and releases every completed texture on failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bitmaps } = mockAssets({ missingPaint: true });
    const nodes = new AtmosphereNodes();
    expect(await voxelProjectionLibrary('/assets', nodes).loadType('HTNK')).toBeNull();
    expect(bitmaps).toHaveLength(2);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
    nodes.dispose();
    mockAssets({ spec: manifest(false) });
    const next = new AtmosphereNodes();
    expect(await voxelProjectionLibrary('/assets', next).loadType('HTNK', ['body', 'turret'])).toBeNull();
    next.dispose();
  });
  it('cancels a decode finishing after disposal instead of reviving an old world', async () => {
    mockAssets();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const closes: ReturnType<typeof vi.fn>[] = [];
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        await ready;
        const close = vi.fn();
        closes.push(close);
        return { width: 320, height: 32, close };
      }),
    );
    const nodes = new AtmosphereNodes(),
      library = voxelProjectionLibrary('/assets', nodes);
    const loading = library.loadType('HTNK');
    await vi.waitFor(() => expect(createImageBitmap).toHaveBeenCalledTimes(4));
    nodes.dispose();
    release();
    expect(await loading).toBeNull();
    for (const close of closes) expect(close).toHaveBeenCalledOnce();
  });
  it('prepares a model ahead of its first instance, which then draws the projected look at once', async () => {
    mockAssets();
    const nodes = new AtmosphereNodes();
    const hd = { nodes, settings: { voxelLook: 'engine' } } as HdRenderer;
    const world = { nodes, voxelProjection: '/vehicles-hd' } as HdWorld;
    const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as Ra2Cache;
    const units = new VoxelUnits(hd, world, cache);
    // The redraw atlas is still loading: an instance built now would show the engine look, then change.
    expect(units.prepare(model, 'unit', `${model.id}@unit`)).toBe(false);
    expect(units.prepare(model, 'unit', `${model.id}@unit`)).toBe(false);
    await vi.waitFor(() => expect(units.prepare(model, 'unit', `${model.id}@unit`)).toBe(true));
    const unit = units.build(model, 'unit', `${model.id}@unit`);
    const sources: Mesh[] = [];
    unit.root.traverse((object) => {
      if (object instanceof Mesh && object.userData.painterDepth) sources.push(object);
    });
    expect(sources.length).toBeGreaterThan(0);
    for (const mesh of sources) expect((mesh.material as { name: string }).name).toContain('-projected');
    nodes.dispose();
  });
  it.each([false, true])(
    'projects only the hull of an alternate turret, with preloaded pages=%s',
    async (preloaded) => {
      mockAssets();
      const nodes = new AtmosphereNodes();
      const hd = {
        nodes,
        settings: { voxelLook: 'engine' },
        terrainDepth: { setCaptured: vi.fn() },
      } as unknown as HdRenderer;
      const world = { nodes, voxelProjection: '/vehicles-hd' } as HdWorld;
      const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as Ra2Cache;
      const units = new VoxelUnits(hd, world, cache);
      const source = {
        ...model,
        turretVariants: { '2': [{ role: 'turret' as const, sections: [syntheticSection(3)] }] },
      };
      const selected = selectVoxelTurretModel(source, 2);
      if (preloaded) await voxelProjectionLibrary('/vehicles-hd', nodes).loadType(model.id);
      const unit = units.build(selected, 'unit', `${model.id}@unit:turret2`);
      const meshes: Mesh[] = [];
      unit.root.traverse((object) => {
        if (object instanceof Mesh && object.userData.painterDepth) meshes.push(object);
      });
      const turretMaterial = meshes[1]!.material;
      units.pose(unit, { x: 512, y: 768, z: 104, facing: 1 }, 2);
      units.setNativeDepth(unit, unit.root.position, 13);
      await vi.waitFor(() => expect((meshes[0]!.material as { name: string }).name).toContain('-projected'));
      expect(meshes).toHaveLength(2);
      expect((meshes[1]!.material as { name: string }).name).not.toContain('-projected');
      expect(unit.turret!.position.x).toBe(48 / 256);
      expect(unit.turret!.rotation.y).toBe(-1);
      // Returning to default uses the original projected gun, independently of the alternate's palette material.
      const normal = units.build(source, 'unit', `${model.id}@unit`);
      expect(((normal.turret!.children[0] as Mesh).material as { name: string }).name).toContain('-projected');
      units.setNativeDepth(unit, unit.root.position, 0, false);
      expect(meshes[1]!.material).toBe(turretMaterial);
      const again = units.build(selected, 'unit', `${model.id}@unit:turret2`);
      expect((again.turret!.children[0] as Mesh).geometry).toBe(meshes[1]!.geometry);
      units.dispose(unit);
      units.dispose(normal);
      units.dispose(again);
      nodes.dispose();
    },
  );
  it.each(['no projection library', 'a type absent from the index'])(
    'settles preparation at once with %s',
    async (kind) => {
      mockAssets({ spec: turretManifest() });
      const nodes = new AtmosphereNodes();
      const hd = { nodes, settings: { voxelLook: 'engine' } } as HdRenderer;
      const world = {
        nodes,
        ...(kind === 'no projection library' ? {} : { voxelProjection: '/vehicles-hd' }),
      } as HdWorld;
      const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as Ra2Cache;
      const units = new VoxelUnits(hd, world, cache);
      if (kind === 'no projection library') expect(units.prepare(model, 'unit', `${model.id}@unit`)).toBe(true);
      // An absent or failed type settles after its lookup and keeps the engine look: nothing more will change.
      else await vi.waitFor(() => expect(units.prepare(model, 'unit', `${model.id}@unit`)).toBe(true));
      const unit = units.build(model, 'unit', `${model.id}@unit`);
      unit.root.traverse((object) => {
        if (object instanceof Mesh && object.userData.painterDepth)
          expect((object.material as { name: string }).name).not.toContain('-projected');
      });
      nodes.dispose();
    },
  );
  it.each([
    { model, spec: manifest(), opacity: 1 },
    { model: turretModel, spec: turretManifest(), opacity: 1 },
    { model, spec: manifest(), opacity: 0.5 },
    { model: turretModel, spec: turretManifest(), opacity: 0.5 },
  ])(
    'updates live $model.id units at opacity $opacity when a type arrives, retaining turret pivots and shadow twins',
    async ({ model: liveModel, spec, opacity }) => {
      mockAssets({ spec });
      const nodes = new AtmosphereNodes();
      const hd = { nodes, settings: { voxelLook: 'engine' } } as HdRenderer;
      const world = { nodes, voxelProjection: '/vehicles-hd' } as HdWorld;
      const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as Ra2Cache;
      const units = new VoxelUnits(hd, world, cache);
      const unit = units.build(liveModel, 'unit', `${liveModel.id}@unit`);
      units.setOpacity(unit, opacity);
      units.setNativeDepth(unit, unit.root.position, 13);
      const meshes: Mesh[] = [];
      unit.root.traverse((object) => {
        // A translucent body's depth-only twins keep their own material (voxels.ts syncDepthPrepasses).
        if (object instanceof Mesh && !isDepthPrepassTwin(object)) meshes.push(object);
      });
      const originals = meshes.map((mesh) => mesh.material);
      await vi.waitFor(() => expect((meshes[0]!.material as { name: string }).name).toContain('-projected'));
      // No pose/publication follows the asynchronous load: the callback itself must retain the native pass.
      for (let i = 0; i < meshes.length; i++) {
        if (meshes[i]!.userData.painterDepth) {
          expect(meshes[i]!.material).not.toBe(originals[i]);
          expect(meshes[i]!.material).toMatchObject({ transparent: true, depthWrite: opacity === 1, opacity });
          expect((meshes[i]!.material as { name: string }).name).toContain(
            opacity === 1 ? ':native-ground' : ':translucent',
          );
        } else expect(meshes[i]!.material).toBe(originals[i]);
      }
      expect(unit.turret!.position.x).toBe(48 / 256);
      expect((unit.turret!.children[0] as Mesh).material).toBe((unit.turret!.children[1] as Mesh).material);
      units.setOpacity(unit, 1);
      units.setNativeDepth(unit, unit.root.position, 0, false);
      for (const mesh of meshes.filter((mesh) => mesh.userData.painterDepth)) {
        expect(mesh.material).toMatchObject({ transparent: false });
        expect((mesh.material as { name: string }).name).toContain('-projected');
        expect((mesh.material as { name: string }).name).not.toContain(':native-ground');
      }
      nodes.dispose();
    },
  );
});

describe('charge-turret variants, interim emission masks and spawn-away part variants', () => {
  function stubImageCanvas() {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(
          readonly width: number,
          readonly height: number,
        ) {}
        getContext() {
          return {
            clearRect() {},
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4).fill(96) }),
          };
        }
      },
    );
  }

  it('validates variantPaint, variantShadows and emission descriptors strictly', () => {
    const spec = manifest();
    spec.parts.body!.variants = { 'spawn-away': 'V3_body-spawn-away.png' };
    spec.parts.body!.variantPaint = { 'spawn-away': 'V3_body-spawn-away_paint.png' };
    spec.parts.body!.variantShadows = {
      'spawn-away': Array.from({ length: 8 }, (_, i) => `V3_body-spawn-away_shadow_${i}.png`),
    };
    spec.parts.turret!.emission = {
      mask: 'SREF_turret-emission.png',
      format: 'r8-linear',
      channel: 'r',
      tint: [0.35, 0.82, 1.0],
      levels: [0, 0.35, 0.68, 1.0],
      driver: 'charge-turret-index',
    };
    expect(parseVoxelProjectionManifest(spec).parts.turret!.emission!.levels).toEqual([0, 0.35, 0.68, 1.0]);
    expect(() =>
      parseVoxelProjectionManifest({
        ...manifest(),
        parts: { body: { ...manifest().parts.body!, variantPaint: { BAD: 'x.png' } } },
      }),
    ).toThrow('variant paint');
    expect(() =>
      parseVoxelProjectionManifest({
        ...manifest(),
        parts: { body: { ...manifest().parts.body!, variantShadows: { 'spawn-away': ['only_one.png'] } } },
      }),
    ).toThrow('variant shadow');
    for (const bad of [
      { mask: '../escape.png', tint: [1, 1, 1], levels: [0, 1], driver: 'charge-turret-index' },
      { mask: 'e.png', format: 'srgb', tint: [1, 1, 1], levels: [0, 1], driver: 'charge-turret-index' },
      { mask: 'e.png', tint: [-1, 1, 1], levels: [0, 1], driver: 'charge-turret-index' },
      { mask: 'e.png', tint: [1, 1, 1], levels: [], driver: 'charge-turret-index' },
      { mask: 'e.png', tint: [1, 1, 1], levels: [0, 9], driver: 'charge-turret-index' },
      { mask: 'e.png', tint: [1, 1, 1], levels: [0, 1], driver: 'unknown' },
    ]) {
      expect(() =>
        parseVoxelProjectionManifest({
          ...manifest(),
          parts: { ...manifest().parts, turret: { ...manifest().parts.turret!, emission: bad } },
        }),
      ).toThrow('emission');
    }
  });

  it('drives interim per-instance SREF turret emission from turretIndex 0..3 and degrades cleanly if mask is missing', async () => {
    const srefSpec: VoxelProjectionManifest = {
      ...manifest(),
      type: 'SREF',
    };
    srefSpec.parts.turret!.emission = {
      mask: 'SREF_turret-emission.png',
      tint: [0.35, 0.82, 1.0],
      levels: [0, 0.35, 0.68, 1.0],
      driver: 'charge-turret-index',
    };
    const srefModel: VoxelModel = {
      ...model,
      id: 'SREF',
      turretVariants: {
        '1': model.parts.filter((p) => p.role !== 'body'),
        '2': model.parts.filter((p) => p.role !== 'body'),
        '3': model.parts.filter((p) => p.role !== 'body'),
      },
    };
    mockAssets({ spec: srefSpec });
    const nodes = new AtmosphereNodes();
    const hd = {
      nodes,
      settings: { voxelLook: 'engine' },
      terrainDepth: { setCaptured: vi.fn() },
    } as unknown as HdRenderer;
    const world = { nodes, voxelProjection: '/vehicles-hd' } as HdWorld;
    const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as Ra2Cache;
    const units = new VoxelUnits(hd, world, cache);
    await vi.waitFor(() => expect(units.prepare(srefModel, 'unit', 'SREF@unit')).toBe(true));

    // Even when VoxelModel selects turretVariant 3, the interim emission driver keeps the HD turret projected.
    const chargedModel = selectVoxelTurretModel(srefModel, 3);
    const idleUnit = units.build(srefModel, 'unit', 'SREF@unit');
    const hotUnit = units.build(chargedModel, 'unit', 'SREF@unit:turret3');
    await vi.waitFor(() => expect(units.loading).toBe(0));
    const idleMeshes = (idleUnit.root as VoxelRoot).partMeshes;
    const hotMeshes = (hotUnit.root as VoxelRoot).partMeshes;
    expect((hotMeshes[1]!.material as { name: string }).name).toContain('-projected');
    expect(hotMeshes[1]!.material).toBe(idleMeshes[1]!.material);

    units.setTurretCharge(idleUnit, 'SREF', 0);
    units.setTurretCharge(hotUnit, 'SREF', 3);
    expect(voxelEmissionBoost(idleMeshes[0])).toBe(0);
    expect(voxelEmissionBoost(idleMeshes[1])).toBe(0);
    expect(voxelEmissionBoost(hotMeshes[0])).toBe(0);
    expect(voxelEmissionBoost(hotMeshes[1])).toBeCloseTo(1.0);
    expect(voxelEmissionBoost(hotMeshes[2])).toBeCloseTo(1.0);
    meshEmissionBoost.update({ object: hotMeshes[1] });
    expect(meshEmissionBoost.value).toBeCloseTo(1.0);
    meshEmissionBoost.update({ object: idleMeshes[1] });
    expect(meshEmissionBoost.value).toBe(0);

    units.setTurretCharge(hotUnit, 'SREF', 1);
    expect(voxelEmissionBoost(hotMeshes[1])).toBeCloseTo(0.35);
    units.setTurretCharge(hotUnit, 'SREF', 2);
    expect(voxelEmissionBoost(hotMeshes[1])).toBeCloseTo(0.68);
    nodes.dispose();

    // Missing optional emission mask file (404): warns once, still loads base pages and renders as today (boost 0).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('index.json'))
          return new Response(JSON.stringify({ version: 1, types: { SREF: 'model.json' } }));
        if (url.endsWith('model.json')) return new Response(JSON.stringify(srefSpec));
        return new Response(url, { status: url.endsWith('SREF_turret-emission.png') ? 404 : 200 });
      }),
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 320, height: 32, close: vi.fn() })),
    );
    const fallbackNodes = new AtmosphereNodes();
    const lib = voxelProjectionLibrary('/vehicles-hd', fallbackNodes);
    const loaded = await lib.loadType('SREF', ['body', 'turret']);
    expect(loaded).not.toBeNull();
    expect(loaded!.parts.turret!.emission).toBeUndefined();
    expect(lib.turretEmissionLevel('SREF', 3)).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
    fallbackNodes.dispose();
  });

  it('selects baked charge-1..3 turret variants across turretIndex 0..3 without double-applying interim emission', async () => {
    const srefSpec: VoxelProjectionManifest = {
      ...manifest(),
      type: 'SREF',
    };
    srefSpec.parts.turret!.variants = {
      'charge-1': 'SREF_turret-charge-1.png',
      'charge-2': 'SREF_turret-charge-2.png',
      'charge-3': 'SREF_turret-charge-3.png',
    };
    srefSpec.parts.turret!.emission = {
      mask: 'SREF_turret-emission.png',
      tint: [0.35, 0.82, 1.0],
      levels: [0, 0.35, 0.68, 1.0],
      driver: 'charge-turret-index',
    };
    const srefModel: VoxelModel = {
      ...model,
      id: 'SREF',
      turretVariants: {
        '1': model.parts.filter((p) => p.role !== 'body'),
        '2': model.parts.filter((p) => p.role !== 'body'),
        '3': model.parts.filter((p) => p.role !== 'body'),
      },
    };
    mockAssets({ spec: srefSpec });
    const nodes = new AtmosphereNodes();
    const hd = {
      nodes,
      settings: { voxelLook: 'engine' },
      terrainDepth: { setCaptured: vi.fn() },
    } as unknown as HdRenderer;
    const world = { nodes, voxelProjection: '/vehicles-hd' } as HdWorld;
    const cache = { paletteRgb: new Map([['unit', new Uint8Array(768)]]) } as Ra2Cache;
    const units = new VoxelUnits(hd, world, cache);
    await vi.waitFor(() => expect(units.prepare(srefModel, 'unit', 'SREF@unit')).toBe(true));

    expect(units.turretVariant('SREF', 0)).toBe('');
    expect(units.turretVariant('SREF', 1)).toBe('charge-1');
    expect(units.turretVariant('SREF', 2)).toBe('charge-2');
    expect(units.turretVariant('SREF', 3)).toBe('charge-3');

    const base = units.build(srefModel, 'unit', 'SREF@unit');
    const c2 = units.build(selectVoxelTurretModel(srefModel, 2), 'unit', 'SREF@unit:turret2#charge-2', 'charge-2');
    const c3 = units.build(selectVoxelTurretModel(srefModel, 3), 'unit', 'SREF@unit:turret3#charge-3', 'charge-3');
    const baseParts = (base.root as VoxelRoot).partMeshes;
    const c2Parts = (c2.root as VoxelRoot).partMeshes;
    const c3Parts = (c3.root as VoxelRoot).partMeshes;

    // Hull keeps the identical projected material; each charge stage binds its own projected turret material.
    expect(c2Parts[0]!.material).toBe(baseParts[0]!.material);
    expect(c3Parts[0]!.material).toBe(baseParts[0]!.material);
    expect((c2Parts[1]!.material as { name: string }).name).toContain('-projected');
    expect((c3Parts[1]!.material as { name: string }).name).toContain('-projected');
    expect(c2Parts[1]!.material).not.toBe(baseParts[1]!.material);
    expect(c3Parts[1]!.material).not.toBe(c2Parts[1]!.material);

    // Active baked charge variant suppresses interim shader emission boost to 0.
    units.setTurretCharge(c3, 'SREF', 3, 'charge-3');
    expect(voxelEmissionBoost(c3Parts[1])).toBe(0);
    nodes.dispose();
  });

  it('loads spawn-away variant colour, variantPaint and 8-layer variantShadows independently of base pages', async () => {
    stubImageCanvas();
    const v3Spec: VoxelProjectionManifest = {
      ...manifest(false),
      type: 'V3',
    };
    v3Spec.parts.body!.shadow = { layers: Array.from({ length: 8 }, (_, i) => `V3_body_shadow_${i}.png`) };
    v3Spec.parts.body!.variants = { 'spawn-away': 'V3_body-spawn-away.png' };
    v3Spec.parts.body!.variantPaint = { 'spawn-away': 'V3_body-spawn-away_paint.png' };
    v3Spec.parts.body!.variantShadows = {
      'spawn-away': Array.from({ length: 8 }, (_, i) => `V3_body-spawn-away_shadow_${i}.png`),
    };
    mockAssets({ spec: v3Spec });
    const nodes = new AtmosphereNodes();
    const library = voxelProjectionLibrary('/vehicles-hd', nodes);
    const base = await library.loadType('V3');
    const away = library.get('V3', ['body'], 'spawn-away');
    expect(base).not.toBeNull();
    expect(away).not.toBeNull();
    expect(away).not.toBe(base);
    expect(away!.parts.body!.colour).not.toBe(base!.parts.body!.colour);
    expect(away!.parts.body!.paint).not.toBe(base!.parts.body!.paint);
    expect(away!.parts.body!.shadow).not.toBe(base!.parts.body!.shadow);
    expect(away!.parts.body!.frameTable).toBe(base!.parts.body!.frameTable);
    const inputs = new VoxelProjectionInputs();
    inputs.bind(away!.parts.body!);
    expect(inputs.colour.value).toBe(away!.parts.body!.colour);
    expect(inputs.paint.value).toBe(away!.parts.body!.paint);
    expect(inputs.shadow.value).toBe(away!.parts.body!.shadow);
    nodes.dispose();
  });
});

describe('per-type projection smoothing in the live view', () => {
  const session = smoothVoxelOptions({ aoRays: 0, bandOut: 0.1 });
  function harness(smoothBuilder: SmoothSectionBuilder | null = null, projected = true) {
    const nodes = new AtmosphereNodes();
    const hd = {
      nodes,
      settings: { voxelLook: 'remaster' },
      terrainDepth: { setCaptured: vi.fn() },
    } as unknown as HdRenderer;
    const world = {
      nodes,
      voxelLook: 'remaster',
      smoothVoxel: session,
      ...(projected ? { voxelProjection: '/vehicles-hd' } : {}),
    } as HdWorld;
    const cache = {
      paletteRgb: new Map([
        ['unit', new Uint8Array(768)],
        ['blue', new Uint8Array(768).fill(60)],
      ]),
    } as Ra2Cache;
    const units = new VoxelUnits(hd, world, cache, undefined, { smoothBuilder });
    return { nodes, units };
  }
  const meshes = (unit: { root: unknown }) => (unit.root as VoxelRoot).partMeshes;

  it.each([false, true])(
    'uses only this type override, with pages preloaded=%s, on the main thread',
    async (preloaded) => {
      const spec = { ...manifest(), smooth: { shape: 'imls' as const } };
      mockAssets({ spec });
      const { nodes, units } = harness();
      const plain = harness(null, false);
      const local = { ...model };
      if (preloaded) await voxelProjectionLibrary('/vehicles-hd', nodes).loadType(local.id);
      const unit = units.build(local, 'unit', 'tank');
      const blue = units.build(local, 'blue', 'tank-blue');
      const baseline = plain.units.build(local, 'unit', 'tank');
      const scene = new Scene();
      scene.add(unit.root, blue.root);
      units.pose(unit, { x: 512, y: 768, z: 104, facing: 1 }, 2);
      units.setNativeDepth(unit, unit.root.position, 13);
      units.setOpacity(unit, 0.5);
      const before = {
        children: [...unit.root.children],
        parts: [...meshes(unit)],
        turret: unit.turret,
        position: unit.root.position.clone(),
      };
      await vi.waitFor(() => expect(units.loading).toBe(0));
      const expected = smoothVoxelPartGeometries(local, { ...session, shape: 'imls' })!;
      expect(expected).not.toBeNull();
      expect(meshes(unit).map((m) => m.geometry)).toEqual(expected);
      expect(meshes(blue).map((m) => m.geometry)).toEqual(expected);
      expect(meshes(baseline).map((m) => m.geometry)).toEqual(smoothVoxelPartGeometries(local, session));
      expect(meshes(baseline)[0]!.geometry).not.toBe(expected[0]);
      expect(unit.root.children).toEqual(before.children);
      expect(meshes(unit)).toEqual(before.parts);
      expect(unit.turret).toBe(before.turret);
      expect(unit.root.position).toEqual(before.position);
      expect(unit.turret!.rotation.y).toBe(-1);
      expect(scene.children).toEqual([unit.root, blue.root]);
      for (const mesh of meshes(unit)) expect(mesh.material).toMatchObject({ opacity: 0.5, transparent: true });
      expect(meshes(units.build(local, 'unit', 'tank')).map((m) => m.geometry)).toEqual(expected);
      units.disposeAll();
      plain.units.disposeAll();
      nodes.dispose();
      plain.nodes.dispose();
    },
  );

  it('leaves an already built mesh unchanged when the manifest has no smooth block', async () => {
    mockAssets();
    const { nodes, units } = harness();
    const local = { ...model };
    const unit = units.build(local, 'unit', 'tank');
    const original = meshes(unit).map((m) => m.geometry);
    await vi.waitFor(() => expect(units.loading).toBe(0));
    expect(meshes(unit).map((m) => m.geometry)).toEqual(original);
    expect(original).toEqual(smoothVoxelPartGeometries(local, session));
    units.disposeAll();
    nodes.dispose();
  });

  it.each(['occupancy', 'imls'] as const)(
    'keeps the effective mesh when %s finishes first off-thread',
    async (first) => {
      mockAssets({ spec: { ...manifest(), smooth: { shape: 'imls' } } });
      const jobs: { shape: string; finish(): void }[] = [];
      const builder: SmoothSectionBuilder = {
        build: (section, options) =>
          new Promise<SmoothMeshData>((resolve) => {
            jobs.push({ shape: options.shape, finish: () => resolve(buildSmoothSection(section, options)) });
          }),
      };
      const { nodes, units } = harness(builder);
      const local = { ...model };
      const unit = units.build(local, 'unit', 'tank');
      expect(units.isStandIn(unit)).toBe(true);
      const original = meshes(unit).map((m) => m.geometry);
      await vi.waitFor(() => expect(jobs.filter((j) => j.shape === 'imls')).toHaveLength(3));
      // The page override did not build anything on the calling thread.
      expect(smoothVoxelPartGeometries(local, { ...session, shape: 'imls' })).toBeNull();
      for (const job of jobs.filter((j) => j.shape === first)) job.finish();
      await vi.waitFor(() => expect(smoothVoxelPartGeometries(local, { ...session, shape: first })).not.toBeNull());
      if (first === 'occupancy') {
        expect(meshes(unit).map((m) => m.geometry)).toEqual(original);
        expect(units.isStandIn(unit)).toBe(true);
      }
      for (const job of jobs.filter((j) => j.shape !== first)) job.finish();
      await vi.waitFor(() => expect(units.loading).toBe(0));
      const expected = smoothVoxelPartGeometries(local, { ...session, shape: 'imls' })!;
      expect(meshes(unit).map((m) => m.geometry)).toEqual(expected);
      expect(units.isStandIn(unit)).toBe(false);
      expect(meshes(units.build(local, 'blue', 'tank-blue')).map((m) => m.geometry)).toEqual(expected);
      expect(units.prepare(local, 'unit', 'tank')).toBe(true);
      units.disposeAll();
      nodes.dispose();
    },
  );
});
