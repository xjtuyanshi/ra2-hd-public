import { afterEach, describe, expect, it } from 'vitest';
import {
  DataTexture,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  NodeUpdateType,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGPURenderer,
  type MeshStandardNodeMaterial,
  type Object3D,
} from 'three/webgpu';
import { frameGroup, lights, objectGroup, renderGroup } from 'three/tsl';
import { AtmosphereNodes } from '../src/atmosphere';
import { TerrainDepth } from '../src/terrainDepth';
import {
  bindingLayoutEpoch,
  installBindingLayoutCacheKey,
  invalidateMaterialCache,
  markFrameUniformsDirty,
  setUniformGroupsEnabled,
  uniformGroupsEnabled,
} from '../src/uniformGroups';
import { buildVoxelGeometry, instantiateVoxel, updateVoxelNativeDepth } from '../src/ra2/voxels';
import { createVoxelProjectionPart } from '../src/ra2/voxelProjection';
import { parseVoxelProjectionManifest } from '../src/ra2/voxelProjectionMath';
import { voxelProjectedMaterialFor } from '../src/ra2/vpl';
import { syntheticModel, syntheticSection } from './fixtures/syntheticVoxels';

function syntheticProjectionManifest() {
  return parseVoxelProjectionManifest({
    version: 1,
    type: 'MTNK',
    frames: 16,
    facingStep: 16,
    scale: 4,
    jacobian: [
      [30, 0, -30],
      [15, -36, 15],
    ],
    house: { first: 16, count: 16 },
    registration: [],
    parts: {
      body: {
        colour: 'body.png',
        paint: 'body-paint.png',
        size: [64, 64],
        frames: Array.from({ length: 16 }, (_, i) => ({
          k: i,
          facing: i * 16,
          pivot: [32, 32],
          rect: [0, 0, 64, 64],
        })),
      },
    },
  });
}

function buildBindings(root: Object3D, mesh: Mesh, material: MeshStandardNodeMaterial) {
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
            groupNode?: { name: string; shared: boolean; updateType: string | null };
            uniforms?: { name: string }[];
            byteLength?: number;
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
  return builder.getBindings();
}

afterEach(() => {
  setUniformGroupsEnabled(true);
});

describe('shared frame and render uniform groups', () => {
  it('hoists scene-constant uniforms out of per-object voxel UBOs and keeps texture nodes out of shared groups', () => {
    const nodes = new AtmosphereNodes();
    const tex = () => {
      const t = new DataTexture(new Uint8Array(16), 2, 2);
      t.needsUpdate = true;
      return t;
    };
    const part = createVoxelProjectionPart(syntheticProjectionManifest(), 'body', tex(), tex());
    const parts = buildVoxelGeometry(syntheticModel([syntheticSection(2)]), new Uint8Array(768), nodes);
    parts[0]!.material = voxelProjectedMaterialFor(new Uint8Array(768), part, nodes);
    const { root: unit } = instantiateVoxel(parts, parts[0]!.material, nodes);
    updateVoxelNativeDepth(unit, new Vector3(1, 0, 1), 0, true);
    unit.updateMatrixWorld(true);
    const mesh = unit.partMeshes[0]!;
    const mat = mesh.material as MeshStandardNodeMaterial;
    mat.lightsNode = lights([new DirectionalLight(0xffffff, 1), new HemisphereLight(0xffffff, 0x444444, 0.5)]);
    (mesh.onBeforeRender as (...args: unknown[]) => void)(null, null, null, mesh.geometry, mat);

    try {
      expect(uniformGroupsEnabled()).toBe(true);
      // TextureNodes must stay off shared UniformGroupNodes to avoid r186 WGSLNodeBuilder._getBindGroup's id crash.
      expect((nodes.lightFieldTexture as { groupNode?: unknown }).groupNode).not.toBe(frameGroup);
      expect((nodes.alive.coverageTexture as { groupNode?: unknown }).groupNode).not.toBe(frameGroup);

      const grouped = buildBindings(unit, mesh, mat);
      expect(grouped.length).toBeLessThanOrEqual(4);
      const frameBind = grouped.find((g) => g.name === 'frame');
      const renderBind = grouped.find((g) => g.name === 'render');
      const objectBind = grouped.find((g) => g.name === 'object');
      expect(frameBind).toBeDefined();
      expect(renderBind).toBeDefined();
      expect(objectBind).toBeDefined();

      const frameUbo = frameBind!.bindings.find((b) => b.isNodeUniformsGroup)!;
      const objectUbo = objectBind!.bindings.find((b) => b.isNodeUniformsGroup)!;
      expect(frameUbo.groupNode?.shared).toBe(true);
      expect(frameUbo.uniforms!.length).toBeGreaterThanOrEqual(65);
      // With frame uniforms hoisted, object UBO shrinks from 111 uniforms (1456 B) down to 43 uniforms (1040 B) before A2.
      expect(objectUbo.uniforms!.length).toBeLessThanOrEqual(45);
      expect(frameBind!.bindings.some((b) => b.isSampledTexture)).toBe(false);

      // Kill switch (?hd-opt-uniformgroups=0) restores all tracked uniforms to objectGroup and bumps material versions.
      const beforeVersion = mat.version;
      expect(setUniformGroupsEnabled(false)).toBe(true);
      invalidateMaterialCache([unit]);
      expect(mat.version).toBeGreaterThan(beforeVersion);

      const ungrouped = buildBindings(unit, mesh, mat);
      expect(ungrouped.find((g) => g.name === 'frame')).toBeUndefined();
      const restoredObjectUbo = ungrouped
        .find((g) => g.name === 'object')!
        .bindings.find((b) => b.isNodeUniformsGroup)!;
      // Frame uniforms return to objectGroup (96 in object + 15 in part when voxelSlotCaching is on, 111 when off).
      expect(restoredObjectUbo.uniforms!.length).toBeGreaterThanOrEqual(95);
    } finally {
      parts.forEach((p) => p.geometry.dispose());
      nodes.dispose();
    }
  });

  it('switches TerrainDepth pass flags between renderGroup and objectGroup cleanly and marks frameGroup dirty', () => {
    const depth = new TerrainDepth(1.5);
    const dummy = new Mesh(new PlaneGeometry(1, 1));
    try {
      expect((depth.reference as { groupNode?: unknown }).groupNode).toBe(frameGroup);
      expect((depth.captureEnabled as { groupNode?: unknown }).groupNode).toBe(renderGroup);
      expect(depth.captureEnabled.updateType).toBe(NodeUpdateType.RENDER);
      expect((depth.enabled as { groupNode?: unknown }).groupNode).toBe(renderGroup);
      expect(depth.enabled.updateType).toBe(NodeUpdateType.RENDER);
      expect((depth.objectCode as { groupNode?: unknown }).groupNode).toBe(objectGroup);

      const v0 = frameGroup.version;
      markFrameUniformsDirty();
      expect(frameGroup.version).toBeGreaterThan(v0);

      setUniformGroupsEnabled(false);
      expect((depth.reference as { groupNode?: unknown }).groupNode).toBe(objectGroup);
      expect((depth.captureEnabled as { groupNode?: unknown }).groupNode).toBe(objectGroup);
      expect(depth.captureEnabled.updateType).toBe(NodeUpdateType.OBJECT);
      expect((depth.enabled as { groupNode?: unknown }).groupNode).toBe(objectGroup);
      expect(depth.enabled.updateType).toBe(NodeUpdateType.OBJECT);

      const uninitRenderer = new WebGPURenderer({ canvas: { width: 1, height: 1 } as HTMLCanvasElement });
      expect(installBindingLayoutCacheKey(uninitRenderer)).toBeNull();

      const mockHost = {
        _nodes: {
          getForRenderCacheKey(ro: { initialCacheKey: number }) {
            return ro.initialCacheKey;
          },
        },
      };
      const restore = installBindingLayoutCacheKey(mockHost);
      expect(restore).toBeTypeOf('function');
      const k0 = mockHost._nodes.getForRenderCacheKey({ initialCacheKey: 123456 });
      const e0 = bindingLayoutEpoch();
      setUniformGroupsEnabled(true);
      expect(bindingLayoutEpoch()).toBeGreaterThan(e0);
      const k1 = mockHost._nodes.getForRenderCacheKey({ initialCacheKey: 123456 });
      expect(k1).not.toBe(k0);
      restore?.();
    } finally {
      dummy.geometry.dispose();
      depth.dispose();
    }
  });
});
