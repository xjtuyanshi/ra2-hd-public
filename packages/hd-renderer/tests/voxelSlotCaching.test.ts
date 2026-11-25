import { afterEach, describe, expect, it } from 'vitest';
import {
  DataTexture,
  DirectionalLight,
  HemisphereLight,
  LinearFilter,
  Mesh,
  OrthographicCamera,
  Scene,
  Vector3,
  WebGPURenderer,
  type MeshStandardNodeMaterial,
  type Object3D,
} from 'three/webgpu';
import { lights } from 'three/tsl';
import { AtmosphereNodes } from '../src/atmosphere';
import {
  invalidateMaterialCache,
  setUniformGroupsEnabled,
  setVoxelSlotCachingEnabled,
  voxelSlotCachingEnabled,
} from '../src/uniformGroups';
import { buildVoxelGeometry, instantiateVoxel, updateVoxelNativeDepth } from '../src/ra2/voxels';
import { createVoxelProjectionPart } from '../src/ra2/voxelProjection';
import { parseVoxelProjectionManifest } from '../src/ra2/voxelProjectionMath';
import { voxelProjectedMaterialFor } from '../src/ra2/vpl';
import { voxelPbrMaterialFor } from '../src/ra2/voxelPbr';
import { VoxelWaterMesh } from '../src/ra2/voxelShadow';
import { syntheticModel, syntheticSection } from './fixtures/syntheticVoxels';

function manifestFor(type: string, width: number, height: number) {
  return parseVoxelProjectionManifest({
    version: 1,
    type,
    frames: 16,
    facingStep: 16,
    scale: 4,
    jacobian: [
      [30, 0, -30],
      [15, -36, 15],
    ],
    house: {
      first: 16,
      count: 16,
      tone: {
        lightness: [0.04, 0.92],
        gamma: 1.1,
        chroma: [0.95, 0.05],
        hue: [15, 60, -5, 0.98],
      },
    },
    registration: [],
    parts: {
      body: {
        colour: 'body.png',
        paint: 'paint.png',
        size: [width, height],
        frames: Array.from({ length: 16 }, (_, i) => ({
          k: i,
          facing: i * 16,
          pivot: [width / 2, height / 2],
          rect: [0, 0, width, height],
        })),
      },
    },
  });
}

function filteredTex(r: number) {
  const tex = new DataTexture(new Uint8Array([r, 0, 0, 255]), 1, 1);
  tex.magFilter = tex.minFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function inspectBindings(root: Object3D, mesh: Mesh, material: MeshStandardNodeMaterial) {
  const renderer = new WebGPURenderer({ canvas: { width: 1, height: 1 } as HTMLCanvasElement });
  renderer.hasFeature = () => false;
  renderer.hasCompatibility = () => false;
  const scene = new Scene();
  scene.add(root);
  const camera = new OrthographicCamera(-100, 100, 100, -100, 0.1, 400);
  const builder = (
    renderer.backend as unknown as {
      createNodeBuilder(
        object: Mesh,
        host: WebGPURenderer,
      ): {
        scene: Scene;
        material: MeshStandardNodeMaterial;
        camera: OrthographicCamera;
        context: { scene?: Scene };
        build(): void;
        getBindings(): {
          name: string;
          bindings: {
            name: string;
            isNodeUniformsGroup?: boolean;
            isSampledTexture?: boolean;
            textureNode?: { value: unknown };
            groupNode?: { name: string; shared: boolean; updateType: string | null };
            uniforms?: { name: string }[];
            update?: () => boolean;
            clone: () => unknown;
          }[];
        }[];
      };
    }
  ).createNodeBuilder(mesh, renderer);
  builder.scene = scene;
  builder.material = material;
  builder.camera = camera;
  builder.context.scene = scene;
  builder.build();
  return { renderer, groups: builder.getBindings() };
}

afterEach(() => {
  setUniformGroupsEnabled(true);
  setVoxelSlotCachingEnabled(true);
});

describe('cached voxel part and house-palette slot bindings', () => {
  it('isolates part/palette textures and uniforms in a static part group within the 4-bind-group WebGPU limit', () => {
    const nodes = new AtmosphereNodes();
    const mtnkColour = filteredTex(200);
    const mtnkPaint = filteredTex(100);
    const htnkColour = filteredTex(50);
    const htnkPaint = filteredTex(25);
    const partMtnk = createVoxelProjectionPart(manifestFor('MTNK', 64, 64), 'body', mtnkColour, mtnkPaint);
    const partHtnk = createVoxelProjectionPart(manifestFor('HTNK', 128, 96), 'body', htnkColour, htnkPaint);
    const redPalette = new Uint8Array(768).fill(220);
    const bluePalette = new Uint8Array(768).fill(40);

    const geomParts1 = buildVoxelGeometry(syntheticModel([syntheticSection(2)]), redPalette, nodes);
    geomParts1[0]!.material = voxelProjectedMaterialFor(redPalette, partMtnk, nodes);
    const { root: unit1 } = instantiateVoxel(geomParts1, geomParts1[0]!.material, nodes);
    updateVoxelNativeDepth(unit1, new Vector3(1, 0, 1), 0, true);
    unit1.updateMatrixWorld(true);

    const geomParts2 = buildVoxelGeometry(syntheticModel([syntheticSection(2)]), bluePalette, nodes);
    geomParts2[0]!.material = voxelProjectedMaterialFor(bluePalette, partHtnk, nodes);
    const { root: unit2 } = instantiateVoxel(geomParts2, geomParts2[0]!.material, nodes);
    updateVoxelNativeDepth(unit2, new Vector3(3, 0, 3), 0, true);
    unit2.updateMatrixWorld(true);

    const sharedLights = lights([new DirectionalLight(0xffffff, 1), new HemisphereLight(0xffffff, 0x444444, 0.5)]);
    const mesh1 = unit1.partMeshes[0]!;
    const mesh2 = unit2.partMeshes[0]!;
    const mat1 = mesh1.material as MeshStandardNodeMaterial;
    const mat2 = mesh2.material as MeshStandardNodeMaterial;
    mat1.lightsNode = sharedLights;
    mat2.lightsNode = sharedLights;

    try {
      expect(voxelSlotCachingEnabled()).toBe(true);
      (mesh1.onBeforeRender as (...args: unknown[]) => void)(null, null, null, mesh1.geometry, mat1);
      const { renderer, groups } = inspectBindings(unit1, mesh1, mat1);
      expect(groups.map((g) => g.name).sort()).toEqual(['frame', 'object', 'part', 'render']);
      expect(groups.length).toBe(4);

      const partGroup = groups.find((g) => g.name === 'part')!;
      const objectGroupBind = groups.find((g) => g.name === 'object')!;
      const partUbo = partGroup.bindings.find((b) => b.isNodeUniformsGroup)!;
      const objectUbo = objectGroupBind.bindings.find((b) => b.isNodeUniformsGroup)!;

      expect(partUbo.groupNode?.shared).toBe(false);
      expect(partUbo.groupNode?.updateType).toBeNull();
      expect(partUbo.uniforms!.length).toBe(15);
      expect(partGroup.bindings.filter((b) => b.isSampledTexture).length).toBe(6);
      // Object UBO holds only per-mesh uniforms (~28) and scene-level non-slot textures (lightField + cloudCoverage).
      expect(objectUbo.uniforms!.length).toBeLessThanOrEqual(30);
      expect(objectGroupBind.bindings.filter((b) => b.isSampledTexture).length).toBeLessThanOrEqual(3);

      // Simulate Three's per-RenderObject cloned bindings and Nodes.updateGroup across two distinct units & multiple frames.
      const nodesMgr = (
        renderer as unknown as {
          _nodes?: { updateGroup(binding: unknown): boolean };
          backend: { createNodeBuilder: unknown };
        }
      )._nodes;
      // Construct cloned per-object part bindings just as NodeBuilderState.createBindings does.
      const clonePartBindings = () =>
        partGroup.bindings.map(
          (b) =>
            b.clone() as {
              isNodeUniformsGroup?: boolean;
              update?: () => boolean;
              buffer?: Float32Array;
              texture?: unknown;
              groupNode: unknown;
            },
        );
      (mesh1.onBeforeRender as (...args: unknown[]) => void)(null, null, null, mesh1.geometry, mat1);
      const ro1Part = clonePartBindings();
      for (const b of ro1Part) b.update?.();
      const ro1UboSnap = Float32Array.from(ro1Part.find((b) => b.isNodeUniformsGroup)!.buffer!);

      (mesh2.onBeforeRender as (...args: unknown[]) => void)(null, null, null, mesh2.geometry, mat2);
      const ro2Part = clonePartBindings();
      for (const b of ro2Part) b.update?.();
      const ro2UboSnap = Float32Array.from(ro2Part.find((b) => b.isNodeUniformsGroup)!.buffer!);

      // Distinct atlas sizes ([64, 64] vs [128, 96]) produce distinct captured UBO buffers and texture bindings.
      expect(ro1UboSnap).not.toEqual(ro2UboSnap);
      expect(ro1Part.some((b) => b.texture === mtnkColour)).toBe(true);
      expect(ro2Part.some((b) => b.texture === htnkColour)).toBe(true);

      if (nodesMgr) {
        for (const b of ro1Part) expect(nodesMgr.updateGroup(b)).toBe(true);
        for (const b of ro1Part) expect(nodesMgr.updateGroup(b)).toBe(false);
      }

      // Also verify remaster PBR LUT uses the static part group and naval reflection twins refresh on variant swap.
      const pbrMat = voxelPbrMaterialFor(redPalette, nodes);
      pbrMat.lightsNode = sharedLights;
      const { root: pbrUnit } = instantiateVoxel(geomParts1, pbrMat, nodes);
      pbrUnit.updateMatrixWorld(true);
      const pbrMesh = pbrUnit.partMeshes[0]!;
      const pbrGroups = inspectBindings(pbrUnit, pbrMesh, pbrMat).groups;
      expect(pbrGroups.length).toBeLessThanOrEqual(4);
      expect(pbrGroups.find((g) => g.name === 'part')).toBeDefined();

      const waterTwin = new VoxelWaterMesh(mesh1, nodes, 'reflection');
      unit1.add(waterTwin);
      const initialTwinVersion = (waterTwin.material as MeshStandardNodeMaterial).version;
      mesh1.material = mat2;
      (waterTwin as unknown as { updateReflectionMaterial(): void }).updateReflectionMaterial();
      expect((waterTwin.material as MeshStandardNodeMaterial).version).toBeGreaterThan(initialTwinVersion);

      // Kill switch (?hd-opt-voxslots=0) moves all 6 part/LUT textures + 15 uniforms back to objectGroup (6 + 3 scene = 9).
      expect(setVoxelSlotCachingEnabled(false)).toBe(true);
      invalidateMaterialCache([unit1]);
      const ungrouped = inspectBindings(unit1, mesh1, mat2).groups;
      expect(ungrouped.find((g) => g.name === 'part')).toBeUndefined();
      expect(ungrouped.find((g) => g.name === 'object')!.bindings.filter((b) => b.isSampledTexture).length).toBe(9);
    } finally {
      geomParts1.forEach((p) => p.geometry.dispose());
      geomParts2.forEach((p) => p.geometry.dispose());
      nodes.dispose();
    }
  });
});
