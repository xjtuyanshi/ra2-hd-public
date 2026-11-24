import {
  contactAOCoverage,
  contactAOCastCoverage,
  contactAOOpacity,
  contactAOExtent,
  contactAOPartsCoverage,
  contactAOPartsOpacity,
  contactAOBarrelTransmission,
  contactAOBlendAmount,
  type ContactAOParts,
} from '../src/ra2/voxelContactAO';
import { describe, expect, it, vi } from 'vitest';
import {
  BackSide,
  BoxGeometry,
  BufferGeometry,
  DoubleSide,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix4,
  OrthographicCamera,
  Vector2,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  NodeFrame,
  Quaternion,
  Vector3,
  Vector4,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from 'three/webgpu';
import { positionGeometry, positionLocal, positionWorld, uniform, vec3 } from 'three/tsl';
import { AtmosphereNodes } from '../src/atmosphere';
import type { ShaderNode } from '../src/tsl';
import { IsoCamera, MIRROR_SKIP_LAYER, PIXELS_PER_CELL_EDGE } from '../src/world';
import { spriteLookFor } from '../src/ra2/spriteLook';
import { instantiateVoxel, updateVoxelNativeDepth, VoxelUnit } from '../src/ra2/voxels';
import { registerVoxelReflectionColour, voxelReflectionColour } from '../src/ra2/voxelReflectionColour';
import {
  AIRBORNE_HEIGHT,
  receivedShadowLight,
  sceneShpShadowOpacity,
  voxelShadowOverlapScale,
  CONTACT_SHADOW_OFFSET,
  CONTACT_SHADOW_OFFSET_PX,
  CONTACT_SHADOW_OPACITY,
  CONTACT_SHADOW_PENUMBRA,
  CONTACT_CLEARANCE_MAX,
  CONTACT_SLOPE_MARGIN,
  ENGINE_SHADOW_OPACITY,
  AIRBORNE_SHADOW_DRIFT_X,
  AIRBORNE_SHADOW_DRIFT_Z,
  AIRBORNE_SHADOW_HALF,
  SHADOW_LIFT,
  SHADOW_COPIES,
  SHADOW_COPY_LIFT,
  SHADOW_DEPTH_STEPS,
  SHADOW_OPACITY,
  SHADOW_PENUMBRA,
  SHADOW_SHEAR_X,
  SHADOW_SHEAR_Z,
  VoxelShadowBatch,
  VoxelShadowMesh,
  VoxelWaterMesh,
  WATER_CONTACT_OPACITY,
  WATER_FOAM_OPACITY,
  WATER_FOAM_SCALE,
  WATER_FOAM_FORWARD_SCALE,
  WATER_FLAT_REFLECTION_OPACITY,
  WATER_REFLECTION_FADE,
  WATER_REFLECTION_OPACITY,
  applyVoxelShadowParams,
  setShadowContact,
  registerContactAO,
  setShadowGround,
  setShadowOrigin,
  shadowOriginProjection,
  shadowProjection,
  shadowShear,
  shadowCopyOpacity,
  shadowPlaneDepth,
  voxelShadowFor,
  voxelShadowMaterial,
  voxelWaterMaterial,
  waterContactProjection,
  waterFoamProjection,
  waterReflectionProjection,
} from '../src/ra2/voxelShadow';

function graphNodes(root: ShaderNode): Set<ShaderNode> {
  const visited = new Set<ShaderNode>();
  const visit = (node: ShaderNode) => {
    if (visited.has(node)) return;
    visited.add(node);
    for (const child of node.getChildren()) visit(child);
  };
  visit(root);
  return visited;
}

/** Evaluate the material's actual alpha graph at a source vertex; shader compilation is covered by vertexBuffers. */
function sampleWaterAlpha(mesh: VoxelWaterMesh | VoxelShadowMesh, local: Vector3): number {
  const frame = new NodeFrame();
  frame.object = mesh;
  const alpha = (mesh.material as MeshBasicNodeMaterial).opacityNode!;
  const visited = new Set<ShaderNode>();
  const update = (node: ShaderNode) => {
    if (visited.has(node)) return;
    visited.add(node);
    if (node.isUniformNode && node.updateType !== 'none') node.update(frame);
    for (const child of node.getChildren()) update(child);
  };
  update(alpha);
  const cache = new Map<ShaderNode, number[]>();
  const evaluate = (node: ShaderNode): number[] => {
    const cached = cache.get(node);
    if (cached) return cached;
    let result: number[];
    if (node === positionGeometry || node === positionLocal) result = local.toArray();
    else if (node === positionWorld) result = local.clone().applyMatrix4(mesh.matrixWorld).toArray();
    else if (node.isInputNode) result = typeof node.value === 'number' ? [node.value] : node.value.toArray();
    else if (node.nodes) result = node.nodes.flatMap(evaluate);
    else if (node.components) result = [...node.components].map((c) => evaluate(node.node)['xyzw'.indexOf(c)]!);
    else if (node.isOperatorNode || node.isMathNode) {
      const a = evaluate(node.aNode);
      const b = node.bNode ? evaluate(node.bNode) : [];
      const c = node.cNode ? evaluate(node.cNode) : [];
      if (node.op === '*' && a.length === 16) {
        result = [0, 1, 2, 3].map((row) => b.reduce((sum, v, col) => sum + a[col * 4 + row]! * v, 0));
      } else if (node.method === 'length') result = [Math.hypot(...a)];
      else if (node.method === 'dot') result = [a.reduce((sum, v, i) => sum + v * b[i]!, 0)];
      else
        result = Array.from({ length: Math.max(a.length, b.length, c.length) }, (_, i) => {
          const x = a[i % a.length]!,
            y = b[i % b.length]!,
            z = c[i % c.length]!;
          switch (node.op ?? node.method) {
            case '+':
              return x + y;
            case '-':
              return x - y;
            case '*':
              return x * y;
            case '/':
              return x / y;
            case 'max':
              return Math.max(x, y);
            case 'min':
              return Math.min(x, y);
            case 'abs':
              return Math.abs(x);
            case 'negate':
              return -x;
            // No screen derivatives on the CPU: the authored edge width alone applies.
            case 'fwidth':
            case 'dFdx':
            case 'dFdy':
              return 0;
            case 'sin':
              return Math.sin(x);
            case 'exp':
              return Math.exp(x);
            case 'log':
              return Math.log(x);
            case 'floor':
              return Math.floor(x);
            case 'fract':
              return x - Math.floor(x);
            case 'mix':
              return x * (1 - z) + y * z;
            case 'clamp':
              return Math.max(y, Math.min(z, x));
            case 'smoothstep': {
              const t = Math.max(0, Math.min(1, (z - x) / (y - x)));
              return t * t * (3 - 2 * t);
            }
            default:
              throw new Error(`Unsupported alpha operation: ${node.op ?? node.method}`);
          }
        });
    } else if (node.node) result = evaluate(node.node);
    else throw new Error(`Unsupported alpha node: ${node.constructor.name}`);
    cache.set(node, result);
    return result;
  };
  return evaluate(alpha)[0]!;
}

describe('voxel water contact', () => {
  it('parses independent review switches and restores defaults without changing renderer frame inputs', () => {
    const nodes = new AtmosphereNodes();
    const other = new AtmosphereNodes();
    const mode = voxelShadowFor(nodes);
    mode.time = 17;
    mode.toCamera.set(0.2, 0.3, 0.4);
    try {
      for (const hard of [false, true]) {
        for (const old of [false, true]) {
          for (const flat of [false, true]) {
            const params = new URLSearchParams();
            if (hard) params.set('vshadow', 'hard');
            if (old) params.set('vnaval', 'old');
            if (flat) params.set('vrefl', 'flat');
            applyVoxelShadowParams(params, nodes);
            expect(mode).toMatchObject({ soft: !hard, naval: !old, reflection: flat ? 'flat' : 'colour', time: 17 });
            expect(mode.toCamera.toArray()).toEqual([0.2, 0.3, 0.4]);
            expect(voxelShadowFor(other)).toMatchObject({ soft: true, naval: true, reflection: 'colour' });
          }
        }
      }
      for (const params of ['', 'vshadow=unknown&vnaval=unknown&vrefl=unknown']) {
        applyVoxelShadowParams(new URLSearchParams(params), nodes);
        expect(mode).toMatchObject({ soft: true, naval: true, reflection: 'colour' });
      }
    } finally {
      nodes.dispose();
      other.dispose();
    }
  });

  it('caches coloured reflections per source material and renderer, with shared flat/foam fallback and owned disposal', () => {
    const nodes = new AtmosphereNodes();
    const other = new AtmosphereNodes();
    const hull = new MeshStandardNodeMaterial({ color: 0xeeeedd });
    const turret = new MeshStandardNodeMaterial({ color: 0xcc2222 });
    const reflection = voxelWaterMaterial(nodes, 'reflection', hull);
    const turretReflection = voxelWaterMaterial(nodes, 'reflection', turret);
    const otherReflection = voxelWaterMaterial(other, 'reflection', hull);
    const flat = voxelWaterMaterial(nodes, 'reflection');
    const foam = voxelWaterMaterial(nodes, 'foam');
    const disposed = new Map<MeshBasicNodeMaterial, number>();
    for (const material of [reflection, turretReflection, otherReflection, flat, foam]) {
      disposed.set(material, 0);
      material.addEventListener('dispose', () => disposed.set(material, disposed.get(material)! + 1));
    }
    try {
      expect(reflection.name).toBe('voxel-reflection-colour');
      expect(reflection.side).toBe(BackSide);
      expect(flat.side).toBe(DoubleSide);
      expect(foam.side).toBe(DoubleSide);
      expect(reflection.colorNode).not.toBeNull();
      // Weather scene changes multiply the flat/foam base colour too; a null graph would lose that path.
      for (const material of [flat, foam]) {
        const inputs = graphNodes(material.colorNode!);
        expect(inputs.has(nodes.sceneObjectMul)).toBe(true);
        expect([...inputs].some((node) => node.isUniformNode && node.value === material.color)).toBe(true);
      }
      expect(flat.color.toArray()).toEqual([0.16, 0.19, 0.22]);
      expect(new Set([reflection, turretReflection, otherReflection, flat, foam]).size).toBe(5);
      expect(voxelWaterMaterial(nodes, 'reflection', hull)).toBe(reflection);
      expect(voxelWaterMaterial(nodes, 'foam', hull)).toBe(foam);
      expect(voxelWaterMaterial(nodes, 'foam', turret)).toBe(foam);
      applyVoxelShadowParams(new URLSearchParams('vrefl=flat'), nodes);
      expect(voxelWaterMaterial(nodes, 'reflection', hull)).toBe(flat);
      expect(voxelWaterMaterial(nodes, 'reflection', turret)).toBe(flat);
      expect(voxelWaterMaterial(other, 'reflection', hull)).toBe(otherReflection);
      applyVoxelShadowParams(new URLSearchParams(), nodes);
      expect(voxelWaterMaterial(nodes, 'reflection', hull)).toBe(reflection);
      expect(voxelWaterMaterial(nodes, 'reflection', turret)).toBe(turretReflection);
      nodes.dispose();
      for (const material of [reflection, turretReflection, flat, foam]) expect(disposed.get(material)).toBe(1);
      expect(disposed.get(otherReflection)).toBe(0);
      other.dispose();
      expect(disposed.get(otherReflection)).toBe(1);
    } finally {
      nodes.dispose();
      other.dispose();
      hull.dispose();
      turret.dispose();
    }
  });

  it('retains a registered reflection and its cache through native/chrono passes without transferring disposal', () => {
    const nodes = new AtmosphereNodes();
    const source = nodes.own(new MeshStandardNodeMaterial());
    const geometry = new BoxGeometry();
    const build = vi.fn(() => vec3(0.2, 0.3, 0.4));
    registerVoxelReflectionColour(source, build);
    const parts = [{ role: 'body' as const, geometry, turretOffset: 0 }];
    const first = instantiateVoxel(parts, source, nodes);
    const second = instantiateVoxel(parts, source, nodes);
    const mesh = first.root.partMeshes[0]!;
    const reflection = first.root.children.find(
      (child): child is VoxelWaterMesh => child instanceof VoxelWaterMesh && child.layer === 'reflection',
    )!;
    const colour = reflection.material;
    const sourceDispose = vi.spyOn(source, 'dispose');
    const reflectionDispose = vi.spyOn(colour, 'dispose');
    let native: MeshStandardNodeMaterial | undefined;
    let chrono: MeshStandardNodeMaterial | undefined;
    try {
      expect(build).toHaveBeenCalledOnce();
      for (const [enabled, opacity] of [
        [false, 1],
        [true, 1],
        [true, 0.5],
        [false, 0.5],
        [false, 1],
        [true, 1],
      ] as const) {
        first.root.setOpacity(opacity);
        updateVoxelNativeDepth(first, first.root.position, 0, enabled);
        first.root.updateMatrixWorld(true);
        expect(reflection.material).toBe(colour);
        expect(voxelWaterMaterial(nodes, 'reflection', mesh.material as MeshStandardNodeMaterial)).toBe(colour);
        if (opacity < 1) chrono = mesh.material as MeshStandardNodeMaterial;
        else if (enabled) native = mesh.material as MeshStandardNodeMaterial;
        // Exercise the registry directly too, matching the review's isolated API reproduction.
        const matrix = uniform(new Matrix4());
        build.mockClear();
        voxelReflectionColour(mesh.material as MeshStandardNodeMaterial, matrix);
        expect(build).toHaveBeenCalledExactlyOnceWith(matrix);
      }
      second.root.setOpacity(0.5);
      second.root.updateMatrixWorld(true);
      const otherChrono = second.root.partMeshes[0]!.material as MeshStandardNodeMaterial;
      expect(otherChrono).not.toBe(chrono);
      expect(voxelWaterMaterial(nodes, 'reflection', otherChrono)).toBe(colour);
      const nativeDispose = vi.spyOn(native!, 'dispose');
      const chronoDispose = vi.spyOn(chrono!, 'dispose');
      const otherChronoDispose = vi.spyOn(otherChrono, 'dispose');
      first.root.setOpacity(1);
      second.root.setOpacity(1);
      first.root.disposeOpacityMaterials();
      first.root.disposeOpacityMaterials();
      expect(chronoDispose).toHaveBeenCalledOnce();
      expect(otherChronoDispose).not.toHaveBeenCalled();
      expect(nativeDispose).not.toHaveBeenCalled();
      expect(sourceDispose).not.toHaveBeenCalled();
      expect(reflectionDispose).not.toHaveBeenCalled();
      second.root.disposeOpacityMaterials();
      expect(otherChronoDispose).toHaveBeenCalledOnce();
      nodes.dispose();
      nodes.dispose();
      expect(sourceDispose).toHaveBeenCalledOnce();
      expect(nativeDispose).toHaveBeenCalledOnce();
      expect(reflectionDispose).toHaveBeenCalledOnce();
      expect(chronoDispose).toHaveBeenCalledOnce();
      expect(otherChronoDispose).toHaveBeenCalledOnce();
    } finally {
      first.root.disposeOpacityMaterials();
      second.root.disposeOpacityMaterials();
      geometry.dispose();
      nodes.dispose();
    }
  });

  it('switches existing twins between source colours and flat review without changing foam or allocating each frame', () => {
    const nodes = new AtmosphereNodes();
    const source = new Mesh();
    const replacement = new MeshBasicNodeMaterial({ color: 0xff2222 });
    const original = source.material;
    const reflection = new VoxelWaterMesh(source, nodes, 'reflection');
    const foam = new VoxelWaterMesh(source, nodes, 'foam');
    const colour = reflection.material;
    const foamMaterial = foam.material;
    try {
      expect(colour).toBe(voxelWaterMaterial(nodes, 'reflection', original));
      for (const params of ['vrefl=flat', '', 'vrefl=flat', '']) {
        applyVoxelShadowParams(new URLSearchParams(params), nodes);
        for (let frame = 0; frame < 3; frame++) {
          reflection.updateMatrixWorld(true);
          foam.updateMatrixWorld(true);
          expect(reflection.material).toBe(params ? voxelWaterMaterial(nodes, 'reflection') : colour);
          expect(foam.material).toBe(foamMaterial);
        }
      }
      source.material = replacement;
      reflection.updateMatrixWorld(true);
      expect(reflection.material).toBe(voxelWaterMaterial(nodes, 'reflection', replacement));
      expect(reflection.material).not.toBe(colour);
      source.material = original;
      reflection.updateMatrixWorld(true);
      expect(reflection.material).toBe(colour);
    } finally {
      source.geometry.dispose();
      original.dispose();
      replacement.dispose();
      nodes.dispose();
    }
  });

  it('keeps x/z straight down and scales foam about the water origin, independent of height', () => {
    const origin = new Vector3(12, 1.4, 23);
    for (const scale of [1, WATER_FOAM_SCALE - 0.02, WATER_FOAM_SCALE, WATER_FOAM_SCALE + 0.02]) {
      const out = new Matrix4();
      expect(waterContactProjection(origin, scale, out)).toBe(out);
      for (const height of [-0.1, 0, 0.3, 2]) {
        const point = origin
          .clone()
          .add(new Vector3(0.7, height, -0.2))
          .applyMatrix4(out);
        expect(point.x).toBeCloseTo(origin.x + 0.7 * scale, 12);
        expect(point.z).toBeCloseTo(origin.z - 0.2 * scale, 12);
        expect(point.y).toBe(origin.y + SHADOW_LIFT);
      }
    }
  });

  it.each([0, Math.PI / 2, 0.7])('widens foam along the source forward axis at facing %s', (facing) => {
    const origin = new Vector3(12, 1.4, 23);
    const source = new Matrix4().makeRotationY(facing).scale(new Vector3(2, 3, 0.5));
    const forward = new Vector3().setFromMatrixColumn(source, 0).normalize();
    const side = new Vector3().setFromMatrixColumn(source, 2).normalize();
    for (const pulse of [-1, 0, 1]) {
      const out = new Matrix4();
      expect(waterFoamProjection(origin, source, pulse, out)).toBe(out);
      for (const [axis, scale] of [
        [forward, WATER_FOAM_FORWARD_SCALE],
        [side, WATER_FOAM_SCALE],
      ] as const) {
        const projected = origin
          .clone()
          .add(axis)
          .setY(origin.y + 0.3)
          .applyMatrix4(out);
        const expected = origin
          .clone()
          .addScaledVector(axis, scale + 0.02 * pulse)
          .setY(origin.y + SHADOW_LIFT);
        expect(projected.distanceTo(expected)).toBeLessThan(1e-12);
      }
    }
  });

  it('gates foam by unflattened source height with a smooth waterline fade', () => {
    const nodes = new AtmosphereNodes();
    const source = new Mesh();
    const foam = new VoxelWaterMesh(source, nodes, 'foam');
    const unit = new Group();
    const scene = new Group();
    unit.position.set(12, 1.4, 23);
    source.position.y = 0.2;
    unit.add(source, foam);
    scene.add(unit);
    setShadowGround(scene, { height: () => 1.4, waterHeight: () => 1.4 });
    try {
      scene.updateMatrixWorld(true);
      const samples = Array.from(
        { length: 256 },
        (_, i) => new Vector3((i % 16) * 0.025, -0.2, Math.floor(i / 16) * 0.025),
      );
      const at = samples.reduce((a, b) => (sampleWaterAlpha(foam, a) > sampleWaterAlpha(foam, b) ? a : b));
      const full = sampleWaterAlpha(foam, at);
      expect(full).toBeGreaterThan(0);
      for (const [height, gate] of [
        [0.02, 1],
        [0.06, 1],
        [0.1, 0.5],
        [0.14, 0],
        [0.3, 0],
      ]) {
        expect(sampleWaterAlpha(foam, at.clone().setY(height! - 0.2))).toBeCloseTo(full * gate!, 12);
      }
    } finally {
      source.geometry.dispose();
      source.material.dispose();
      nodes.dispose();
    }
  });

  it('keeps noise deterministic on the renderer clock, with broad gaps and slow drift', () => {
    const nodes = new AtmosphereNodes();
    const source = new Mesh();
    const foam = new VoxelWaterMesh(source, nodes, 'foam');
    const mode = voxelShadowFor(nodes);
    const points = Array.from(
      { length: 256 },
      (_, i) => new Vector3((i % 16) * 0.025, 0.02, Math.floor(i / 16) * 0.025),
    );
    try {
      mode.time = 4;
      const first = points.map((p) => sampleWaterAlpha(foam, p));
      expect(points.map((p) => sampleWaterAlpha(foam, p))).toEqual(first);
      expect(first.filter((a) => a === 0).length).toBeGreaterThan(points.length / 5);
      expect(Math.max(...first)).toBeCloseTo(shadowCopyOpacity(WATER_FOAM_OPACITY), 12);
      expect(first.every((a) => a >= 0 && a <= shadowCopyOpacity(WATER_FOAM_OPACITY))).toBe(true);
      mode.time += 1;
      expect(points.map((p) => sampleWaterAlpha(foam, p))).not.toEqual(first);
      mode.time = 4;
      expect(points.map((p) => sampleWaterAlpha(foam, p))).toEqual(first);
    } finally {
      source.geometry.dispose();
      source.material.dispose();
      nodes.dispose();
    }
  });

  it.each([WebGLCoordinateSystem, WebGPUCoordinateSystem])(
    'flattens mirrored points to the same orthographic screen xy (coordinate system %s)',
    (coordinateSystem) => {
      const iso = new IsoCamera();
      iso.camera.coordinateSystem = coordinateSystem;
      iso.target.set(12, 1.4, 23);
      iso.zoom = 3;
      iso.resize(1000, 700);
      iso.update();
      const view = new Vector3().setFromMatrixColumn(iso.camera.matrixWorld, 2);
      const out = new Matrix4();
      expect(waterReflectionProjection(iso.target, view, out)).toBe(out);
      for (const height of [0, 0.1, WATER_REFLECTION_FADE, 2]) {
        const original = new Vector3(12.7, iso.target.y + height, 22.8);
        const flattened = original.clone().applyMatrix4(out);
        expect(flattened.y).toBe(iso.target.y + SHADOW_LIFT);
        const screen = flattened.project(iso.camera);
        const mirrored = original
          .clone()
          .setY(iso.target.y - height)
          .project(iso.camera);
        expect(screen.x).toBeCloseTo(mirrored.x, 12);
        expect(screen.y).toBeCloseTo(mirrored.y, 12);
      }
    },
  );

  it.each(['colour', 'flat'] as const)(
    'fades the %s reflection using source height while retaining bounded, clock-driven ripple',
    (variant) => {
      const nodes = new AtmosphereNodes();
      const source = new Mesh();
      const mode = voxelShadowFor(nodes);
      mode.reflection = variant;
      const reflection = new VoxelWaterMesh(source, nodes, 'reflection');
      const unit = new Group();
      const scene = new Group();
      unit.position.set(12, 1.4, 23);
      source.position.y = 0.2;
      source.scale.set(1.5, 2, 0.7);
      source.rotation.y = 0.6;
      unit.add(source, reflection);
      scene.add(unit);
      setShadowGround(scene, { height: () => 1.4, waterHeight: () => 1.4 });
      const opacity = variant === 'colour' ? WATER_REFLECTION_OPACITY : WATER_FLAT_REFLECTION_OPACITY;
      try {
        scene.updateMatrixWorld(true);
        expect(reflection.matrixWorld.determinant()).toBe(0);
        expect(source.matrixWorld.determinant()).toBeGreaterThan(0);
        for (const height of [-1, -WATER_REFLECTION_FADE, -0.25, 0, 0.25, WATER_REFLECTION_FADE, 1]) {
          const local = new Vector3(0.2, (height - 0.2) / 2, -0.1);
          const alpha = sampleWaterAlpha(reflection, local);
          const faded = opacity * Math.max(0, 1 - Math.abs(height) / WATER_REFLECTION_FADE);
          expect(alpha).toBeGreaterThanOrEqual(faded * 0.76 - 1e-12);
          expect(alpha).toBeLessThanOrEqual(faded + 1e-12);
          if (Math.abs(height) >= WATER_REFLECTION_FADE) expect(alpha).toBeCloseTo(0, 12);
        }
        const local = new Vector3(0.2, -0.1, -0.1);
        const first = sampleWaterAlpha(reflection, local);
        mode.time = 1;
        const second = sampleWaterAlpha(reflection, local);
        expect(second).not.toBe(first);
        mode.time = 0;
        expect(sampleWaterAlpha(reflection, local)).toBe(first);
        expect(sampleWaterAlpha(reflection, local.clone().setX(0.23))).not.toBe(first);
        source.position.y += WATER_REFLECTION_FADE;
        scene.updateMatrixWorld(true);
        expect(sampleWaterAlpha(reflection, local)).toBeCloseTo(0, 12);
      } finally {
        source.geometry.dispose();
        source.material.dispose();
        nodes.dispose();
      }
    },
  );

  it.each([WebGLCoordinateSystem, WebGPUCoordinateSystem])(
    'preserves mirrored back-face winding even though the flattened matrix has zero determinant (coordinate system %s)',
    (coordinateSystem) => {
      const iso = new IsoCamera();
      iso.camera.coordinateSystem = coordinateSystem;
      iso.target.set(0, 0, 0);
      iso.resize(800, 600);
      iso.update();
      const view = new Vector3().setFromMatrixColumn(iso.camera.matrixWorld, 2);
      const projection = waterReflectionProjection(iso.target, view, new Matrix4());
      const mirror = new Matrix4().makeScale(1, -1, 1);
      const triangle = [new Vector3(0, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];
      const screenArea = (matrix: Matrix4) => {
        const [a, b, c] = triangle.map((p) => p.clone().applyMatrix4(matrix).project(iso.camera));
        return (b!.x - a!.x) * (c!.y - a!.y) - (b!.y - a!.y) * (c!.x - a!.x);
      };
      expect(screenArea(new Matrix4())).toBeGreaterThan(0);
      expect(screenArea(mirror)).toBeLessThan(0);
      expect(screenArea(projection)).toBeCloseTo(screenArea(mirror), 12);
      expect(mirror.determinant()).toBe(-1);
      // Three cannot infer the winding inversion from this determinant: coloured twins explicitly use BackSide.
      expect(projection.determinant()).toBe(0);
    },
  );

  it.each(['colour', 'flat'] as const)(
    'keeps %s reflection on water and preserves land/flight/override twins',
    (variant) => {
      const nodes = new AtmosphereNodes();
      const geometry = new BufferGeometry();
      const material = new MeshStandardNodeMaterial();
      const unit = instantiateVoxel([{ role: 'body', turretOffset: 0, geometry }], material, nodes);
      const scene = new Group();
      scene.add(unit.root);
      let water = false;
      let samples = 0;
      setShadowGround(scene, {
        height: () => 0.4,
        normal: (_x, _z, out) => out.set(0.2, 1, -0.1).normalize(),
        waterHeight: (x, z) => {
          expect(x).toBe(10);
          expect(z).toBe(20);
          samples++;
          return water ? 0.4 : undefined;
        },
      });
      unit.root.position.set(10, 0.4, 20);
      unit.root.rotation.y = 0.7;
      const shadows = unit.root.children.filter((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh);
      const decals = unit.root.children.filter((o): o is VoxelWaterMesh => o instanceof VoxelWaterMesh);
      const mode = voxelShadowFor(nodes);
      mode.reflection = variant;
      try {
        expect(shadows).toHaveLength(5);
        expect(decals).toHaveLength(6);
        for (const twin of [...shadows, ...decals]) expect(twin.geometry).toBe(geometry);
        scene.updateMatrixWorld(true);
        const land = shadows.map((s) => s.matrixWorld.clone());
        expect(decals.every((d) => !d.visible)).toBe(true);
        water = true;
        scene.updateMatrixWorld(true);
        expect(samples).toBeGreaterThan(0);
        expect(shadows.every((s) => s.onWater && s.visible)).toBe(true);
        expect(decals.every((d) => d.visible && d.onWater)).toBe(true);
        const sourcePoint = new Vector3(0.6, 0.3, -0.2).applyMatrix4(shadows[0]!.source.matrixWorld);
        const contact = new Vector3(0.6, 0.3, -0.2).applyMatrix4(shadows[0]!.matrixWorld);
        expect(contact.x).toBeCloseTo(sourcePoint.x, 12);
        expect(contact.z).toBeCloseTo(sourcePoint.z, 12);
        for (const twin of [...shadows, ...decals]) {
          const p = new Vector3(0.6, 0.3, -0.2).applyMatrix4(twin.matrixWorld);
          expect(p.y).toBeCloseTo(twin.planeConstant, 12);
        }
        const foam = decals.find((d) => d.layer === 'foam')!;
        const reflection = decals.find((d) => d.layer === 'reflection')!;
        expect(reflection.planeConstant).toBeLessThan(
          Math.min(...decals.filter((d) => d.layer === 'foam').map((d) => d.planeConstant)),
        );
        expect(reflection.renderOrder).toBeLessThan(Math.min(...shadows.map((s) => s.renderOrder)));
        expect(reflection.material).toBe(voxelWaterMaterial(nodes, 'reflection', material));
        const reflectedMaterial = reflection.material as MeshBasicNodeMaterial;
        expect(reflectedMaterial.depthWrite).toBe(true);
        expect(reflectedMaterial.forceSinglePass).toBe(true);
        expect(reflectedMaterial.depthNode).not.toBeNull();
        expect(Math.max(...decals.map((d) => d.planeConstant))).toBeLessThan(
          Math.min(...shadows.map((s) => s.planeConstant)),
        );
        expect(foam.renderOrder).toBeGreaterThan(Math.max(...shadows.map((s) => s.renderOrder)));
        mode.time = 0.5;
        scene.updateMatrixWorld(true);
        const breathing = foam.matrixWorld.clone();
        expect(foam.foamPulse).toBe(1);
        scene.updateMatrixWorld(true);
        expect(foam.matrixWorld.elements).toEqual(breathing.elements);
        mode.time += 2;
        scene.updateMatrixWorld(true);
        expect(foam.matrixWorld.elements).toEqual(breathing.elements);
        mode.naval = false;
        scene.updateMatrixWorld(true);
        shadows.forEach((s, i) => expect(s.matrixWorld.elements).toEqual(land[i]!.elements));
        expect(decals.every((d) => !d.visible)).toBe(true);
        mode.naval = true;
        for (const height of [AIRBORNE_HEIGHT + 0.01, AIRBORNE_SHADOW_HALF]) {
          unit.root.position.y = 0.4 + height;
          mode.naval = false;
          scene.updateMatrixWorld(true);
          const airborne = shadows.map((s) => s.matrixWorld.clone());
          mode.naval = true;
          scene.updateMatrixWorld(true);
          shadows.forEach((s, i) => expect(s.matrixWorld.elements).toEqual(airborne[i]!.elements));
          expect(decals.every((d) => !d.visible)).toBe(true);
        }
        setShadowOrigin(unit.root, new Vector3(8, 0.9, 18));
        scene.updateMatrixWorld(true);
        const override = shadows.map((s) => s.matrixWorld.clone());
        mode.naval = false;
        scene.updateMatrixWorld(true);
        shadows.forEach((s, i) => expect(s.matrixWorld.elements).toEqual(override[i]!.elements));
        expect(decals.every((d) => !d.visible)).toBe(true);
        setShadowOrigin(unit.root);
        unit.root.position.y = 0.4;
        water = false;
        mode.naval = true;
        scene.updateMatrixWorld(true);
        shadows.forEach((s, i) => expect(s.matrixWorld.elements).toEqual(land[i]!.elements));
      } finally {
        geometry.dispose();
        material.dispose();
        nodes.dispose();
      }
    },
  );

  it('composes water opacity independently of the land preset and uses the deterministic foam pulse', () => {
    const nodes = new AtmosphereNodes();
    const source = new Mesh();
    const shadow = new VoxelShadowMesh(source, nodes);
    const foam = new VoxelWaterMesh(source, nodes, 'foam');
    const frame = new NodeFrame();
    try {
      spriteLookFor(nodes).shadowDarkness.value = 2;
      voxelShadowFor(nodes).soft = false;
      shadow.onWater = true;
      frame.object = shadow;
      const opacity = voxelShadowMaterial(nodes).opacityNode!;
      opacity.update(frame);
      expect(1 - (1 - (opacity as unknown as { value: number }).value) ** 5).toBeCloseTo(WATER_CONTACT_OPACITY, 14);
      const points = Array.from(
        { length: 256 },
        (_, i) => new Vector3((i % 16) * 0.025, 0.02, Math.floor(i / 16) * 0.025),
      );
      for (const pulse of [-1, 0, 1]) {
        foam.foamPulse = pulse;
        const alpha = Math.max(...points.map((p) => sampleWaterAlpha(foam, p)));
        expect(1 - (1 - alpha) ** 5).toBeCloseTo(WATER_FOAM_OPACITY * (1 + 0.03 * pulse), 14);
      }
      expect(WATER_REFLECTION_OPACITY).toBe(0.6);
      expect(WATER_FLAT_REFLECTION_OPACITY).toBe(0.3);
      expect(WATER_REFLECTION_FADE).toBe(0.8);
    } finally {
      source.geometry.dispose();
      source.material.dispose();
      nodes.dispose();
    }
  });
});

describe('voxel twin visibility', () => {
  it('keeps hiding done by other code (sandbox bake isolation) until the wanted state changes', () => {
    const nodes = new AtmosphereNodes();
    const unit = instantiateVoxel(
      [{ role: 'body', turretOffset: 0, geometry: new BufferGeometry() }],
      new MeshStandardNodeMaterial(),
      nodes,
    );
    const scene = new Group();
    scene.add(unit.root);
    let water = false;
    setShadowGround(scene, { height: () => 0, waterHeight: () => (water ? 0 : undefined) });
    const twins = unit.root.children.filter(
      (o): o is VoxelShadowMesh | VoxelWaterMesh => o instanceof VoxelShadowMesh || o instanceof VoxelWaterMesh,
    );
    scene.updateMatrixWorld(true);
    expect(twins.filter((t) => t.visible)).toHaveLength(5);
    for (const twin of twins) twin.visible = false;
    scene.updateMatrixWorld(true);
    scene.updateMatrixWorld(true);
    expect(twins.some((t) => t.visible)).toBe(false);
    // A real change (the unit reaches water) still shows the water layers.
    water = true;
    scene.updateMatrixWorld(true);
    expect(twins.filter((t) => t instanceof VoxelWaterMesh && t.visible)).toHaveLength(6);
  });
});

describe('voxel shadow origin override', () => {
  it('translates world geometry before projecting onto flat or sloped ground', () => {
    const drawn = new Vector3(10, 6, 20);
    const physical = new Vector3(8, 1.2, 18);
    const ground = new Vector3(8, 0.4, 18);
    for (const normal of [new Vector3(0, 1, 0), new Vector3(0.3, 1, -0.2).normalize()]) {
      const matrix = shadowOriginProjection(drawn, physical, ground, normal);
      for (const offset of [new Vector3(), new Vector3(0.7, 0.4, -0.3)]) {
        const projected = drawn.clone().add(offset).applyMatrix4(matrix);
        const expected = physical.clone().add(offset).applyMatrix4(shadowProjection(ground, normal));
        expect(projected.distanceTo(expected)).toBeLessThan(1e-12);
      }
      const out = new Matrix4();
      expect(shadowOriginProjection(drawn, physical, ground, normal, out)).toBe(out);
      expect(out.elements).toEqual(matrix.elements);
    }
  });

  it.each([0, AIRBORNE_HEIGHT, AIRBORNE_HEIGHT + 0.01, AIRBORNE_SHADOW_HALF, 3 * AIRBORNE_SHADOW_HALF])(
    'preserves ordinary ground/airborne units and restores them after clearing an override (height %s)',
    (height) => {
      const nodes = new AtmosphereNodes();
      const scene = new Group();
      const root = new Group();
      const source = new Mesh();
      const shadow = new VoxelShadowMesh(source, nodes);
      const g = 0.4;
      root.position.set(10, g + height, 20);
      root.rotation.y = 0.7;
      root.add(source, shadow);
      scene.add(root);
      setShadowGround(scene, () => g);
      try {
        scene.updateMatrixWorld(true);
        const ordinary = shadow.matrixWorld.clone();
        const local = new Vector3(0.6, 0.3, -0.2);
        const worldOffset = local.clone().applyAxisAngle(new Vector3(0, 1, 0), root.rotation.y);
        const p = local.clone().applyMatrix4(ordinary);
        const airborne = height > AIRBORNE_HEIGHT;
        const scale = airborne ? AIRBORNE_SHADOW_HALF / (AIRBORNE_SHADOW_HALF + height) : 1;
        const shearHeight = worldOffset.y + (airborne ? 0 : height);
        expect(p.x).toBeCloseTo(
          10 +
            (airborne ? AIRBORNE_SHADOW_DRIFT_X * height : 0) +
            scale * (worldOffset.x + SHADOW_SHEAR_X * shearHeight),
          12,
        );
        expect(p.z).toBeCloseTo(
          20 +
            (airborne ? AIRBORNE_SHADOW_DRIFT_Z * height : 0) +
            scale * (worldOffset.z + SHADOW_SHEAR_Z * shearHeight),
          12,
        );
        expect(p.y).toBeCloseTo(g + SHADOW_LIFT, 12);
        const physical = new Vector3(8, g + 0.5, 18);
        setShadowOrigin(root, physical);
        physical.set(100, 100, 100);
        scene.updateMatrixWorld(true);
        const origin = new Vector3().applyMatrix4(shadow.matrixWorld);
        expect(origin.x).toBeCloseTo(8 + SHADOW_SHEAR_X * 0.5, 12);
        expect(origin.z).toBeCloseTo(18 + SHADOW_SHEAR_Z * 0.5, 12);
        setShadowOrigin(root);
        scene.updateMatrixWorld(true);
        expect(shadow.matrixWorld.elements).toEqual(ordinary.elements);
      } finally {
        source.geometry.dispose();
        source.material.dispose();
        nodes.dispose();
      }
    },
  );
});

describe('voxel contact shadow of a grounded unit', () => {
  /** Screen axes of the fixed dimetric camera in world space: right, and the direction towards the camera. */
  const RIGHT = new Vector3(1, 0, -1).normalize();
  const VIEW = new Vector3(Math.sqrt(1.5), 1, Math.sqrt(1.5)).normalize();
  const SCREEN_UP = new Vector3().crossVectors(VIEW, RIGHT).normalize();

  function unit(ground: Parameters<typeof setShadowGround>[1], bodyGeometry: BufferGeometry = new BufferGeometry()) {
    const nodes = new AtmosphereNodes();
    const placed = instantiateVoxel(
      [
        { role: 'body', turretOffset: 0, geometry: bodyGeometry },
        { role: 'turret', turretOffset: 0.2, geometry: new BufferGeometry() },
      ],
      new MeshStandardNodeMaterial(),
      nodes,
    );
    const scene = new Group();
    scene.add(placed.root);
    setShadowGround(scene, ground);
    const shadows = placed.root.children.filter((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh);
    const body = shadows.filter((twin) => twin.source.parent === placed.root);
    const turret = shadows.filter((twin) => twin.source.parent !== placed.root);
    return { nodes, scene, root: placed.root, body, turret };
  }

  it('replaces the contact stack with one soft footprint and restores flight, water and defaults', () => {
    const geometry = new BoxGeometry(0.8, 0.25, 0.45);
    const u = unit(() => 0, geometry);
    const material = u.body[0]!.source.material as MeshStandardNodeMaterial;
    try {
      setShadowContact(u.root, true, undefined, true);
      u.scene.updateMatrixWorld(true);
      const legacy = u.body[0]!.matrixWorld.clone();
      registerContactAO(material, { transmission: 0.6, softness: 0.055, offset: 0.4 });
      u.root.rotation.y = 0.8;
      u.scene.updateMatrixWorld(true);
      expect(u.body.filter((t) => t.visible)).toHaveLength(1);
      expect(u.turret.every((t) => !t.visible)).toBe(true);
      const twin = u.body[0]!;
      expect(twin.geometry.getAttribute('position').count).toBe(4);
      expect(twin.geometry.index!.count).toBe(6);
      expect(twin.ao?.transmission).toBe(0.6);
      expect(sampleWaterAlpha(twin, new Vector3())).toBeCloseTo(1 - 0.6 ** 2.2, 12);
      expect(sampleWaterAlpha(twin, new Vector3(0.4 + 0.055, 0, 0))).toBeCloseTo(0, 12);
      const halfway = sampleWaterAlpha(twin, new Vector3(0.4 + 0.055 / 2, 0, 0));
      expect(halfway).toBeCloseTo((1 - 0.6 ** 2.2) / 2, 6);
      expect(twin.matrixWorld.elements[0]).toBeCloseTo(Math.cos(0.8), 12);
      expect(twin.matrixWorld.elements[12]).toBeCloseTo(CONTACT_SHADOW_OFFSET * 0.4, 12);
      expect(twin.planeConstant).toBeCloseTo(SHADOW_LIFT, 12);
      for (let i = 0; i <= 10; i++) {
        const d = (i * 0.055) / 10;
        const alpha = sampleWaterAlpha(twin, new Vector3(0.4 + d, 0, 0));
        expect(alpha).toBeCloseTo((1 - 0.6 ** 2.2) * contactAOCoverage(0.4 + d, 0, 0.4, 0.225, 0.055), 5);
      }
      updateVoxelNativeDepth(u.root, new Vector3(), 0, true);
      u.scene.updateMatrixWorld(true);
      expect(twin.ao?.transmission).toBe(0.6);
      u.root.setOpacity(0.5);
      u.scene.updateMatrixWorld(true);
      expect(twin.ao?.transmission).toBe(0.6);
      u.root.setOpacity(1);
      updateVoxelNativeDepth(u.root, new Vector3(), 0, false);
      u.scene.updateMatrixWorld(true);
      const quad = twin.geometry;
      const disposed = vi.fn();
      quad.addEventListener('dispose', disposed);
      registerContactAO(material);
      u.root.rotation.y = 0;
      u.scene.updateMatrixWorld(true);
      expect(u.body.every((t) => t.visible)).toBe(true);
      expect(twin.matrixWorld.elements).toEqual(legacy.elements);
      expect(twin.geometry).toBe(geometry);
      registerContactAO(material, { transmission: 0.6, softness: 0.055, offset: 0.4 });
      setShadowOrigin(u.root, new Vector3(0, 1, 0));
      u.scene.updateMatrixWorld(true);
      expect(twin.ao).toBeUndefined();
      expect(twin.contact).toBe(false);
      setShadowOrigin(u.root);
      setShadowGround(u.scene, { height: () => 0, waterHeight: () => 0 });
      u.scene.updateMatrixWorld(true);
      expect(twin.onWater).toBe(true);
      expect(twin.ao).toBeUndefined();
      geometry.dispose();
      expect(disposed).toHaveBeenCalledOnce();
    } finally {
      u.nodes.dispose();
    }
  });

  it('takes a building shadow under it in the enhanced look: body light and darken-once contact', () => {
    const geometry = new BoxGeometry(0.8, 0.25, 0.45);
    let cover = 1;
    const u = unit({ height: () => 0, shadeAt: () => cover }, geometry);
    const material = u.body[0]!.source.material as MeshStandardNodeMaterial;
    const look = spriteLookFor(u.nodes);
    try {
      registerContactAO(material, { transmission: 0.6, softness: 0.055, offset: 0 });
      u.scene.updateMatrixWorld(true);
      const twin = u.body[0]!;
      const core = 1 - 0.6 ** 2.2;
      // Faithful look: the original's fully lit vehicle and its own contact shadow, whatever lies under it.
      expect(u.root.userData.groundShade).toBeUndefined();
      expect(twin.groundCover).toBe(0);
      expect(sampleWaterAlpha(twin, new Vector3())).toBeCloseTo(core, 12);
      look.enabled.value = 1;
      look.shadowDarkness.value = 1.15;
      const shp = sceneShpShadowOpacity(true, 1.15);
      for (const c of [1, 0.4]) {
        cover = c;
        u.scene.updateMatrixWorld(true);
        expect(twin.groundCover).toBe(c);
        expect(u.root.userData.groundShade).toBeCloseTo(receivedShadowLight(c, shp), 12);
        expect(sampleWaterAlpha(twin, new Vector3())).toBeCloseTo(core * voxelShadowOverlapScale(core, c, shp), 12);
      }
      // The run-time override of the receive share (live comparisons) applies on the next frame and clears back.
      look.vehicleShadowReceive = 0.6;
      u.scene.updateMatrixWorld(true);
      expect(u.root.userData.groundShade).toBeCloseTo(receivedShadowLight(0.4, shp, 0.6), 12);
      look.vehicleShadowReceive = undefined;
      u.scene.updateMatrixWorld(true);
      expect(u.root.userData.groundShade).toBeCloseTo(receivedShadowLight(0.4, shp), 12);
      // Out of the shadow (and off the ground) nothing is left behind on the unit.
      cover = 0;
      u.scene.updateMatrixWorld(true);
      expect(u.root.userData.groundShade).toBeUndefined();
      expect(sampleWaterAlpha(twin, new Vector3())).toBeCloseTo(core, 12);
      // A darker page setting is held at the building shadows' darkness.
      registerContactAO(material, { transmission: 0.3, softness: 0.055, offset: 0 });
      u.scene.updateMatrixWorld(true);
      expect(1 - 0.3 ** 2.2).toBeGreaterThan(shp);
      expect(sampleWaterAlpha(twin, new Vector3())).toBeCloseTo(shp, 12);
      look.enabled.value = 0;
      expect(sampleWaterAlpha(twin, new Vector3())).toBeCloseTo(1 - 0.3 ** 2.2, 12);
      look.enabled.value = 1;
      registerContactAO(material, { transmission: 0.6, softness: 0.055, offset: 0 });
      cover = 1;
      u.root.position.y = 1;
      u.scene.updateMatrixWorld(true);
      expect(u.root.userData.groundShade).toBeUndefined();
      expect(u.root.userData.groundShadow).toBeUndefined();
    } finally {
      look.enabled.value = 0;
      look.shadowDarkness.value = 1;
      registerContactAO(material);
      u.nodes.dispose();
    }
  });

  it('sweeps one cached quad in a constant world direction across hull facings and light shares', () => {
    const geometry = new BoxGeometry(0.8, 0.25, 0.45);
    const u = unit(() => 0, geometry);
    const twin = u.body[0]!;
    const material = twin.source.material as MeshStandardNodeMaterial;
    const ao = { transmission: 0.6, softness: 0.055, offset: 0.4 };
    const cast = { transmission: 0.45, length: 0.25, spread: 1.5, fade: 0.5 };
    const options = { ...ao, cast };
    const oldShear = { ...shadowShear };
    try {
      registerContactAO(material, ao);
      u.scene.updateMatrixWorld(true);
      const legacyQuad = twin.geometry;
      for (const local of [new Vector3(), new Vector3(0.42, 0, 0), new Vector3(0.6, 0, 0)]) {
        const core = contactAOCoverage(local.x, local.z, 0.4, 0.225, ao.softness);
        expect(contactAOCastCoverage(local.x, local.z, 0.4, 0.225, ao.softness, [1, 0])).toBe(0);
        expect(contactAOOpacity(core, 1, ao)).toBe((1 - ao.transmission ** 2.2) * core);
        expect(sampleWaterAlpha(twin, local)).toBeCloseTo(contactAOOpacity(core, 0, ao), 6);
      }
      registerContactAO(material, options);
      u.scene.updateMatrixWorld(true);
      const castQuad = twin.geometry;
      expect(castQuad).not.toBe(legacyQuad);
      const extent = contactAOExtent(options);
      for (const axis of ['x', 'z'] as const) {
        expect(castQuad.boundingBox!.min[axis]).toBeCloseTo(geometry.boundingBox!.min[axis] - extent, 6);
        expect(castQuad.boundingBox!.max[axis]).toBeCloseTo(geometry.boundingBox!.max[axis] + extent, 6);
      }
      expect(u.body.filter((t) => t.visible)).toHaveLength(1);
      for (const shear of [
        { x: 0.4, z: -0.07 },
        { x: -0.3, z: 0.9 },
        { x: 0, z: 0 },
      ]) {
        Object.assign(shadowShear, shear);
        const direction = new Vector3(shear.x, 0, shear.z).normalize();
        for (const facing of [0, 0.8, Math.PI / 2, Math.PI, 5.9]) {
          u.root.rotation.y = facing;
          u.scene.updateMatrixWorld(true);
          expect(twin.geometry).toBe(castQuad);
          const [dx, dz] = twin.aoDirection.toArray();
          const world = new Vector3(dx, 0, dz).transformDirection(twin.matrixWorld);
          expect(world.distanceTo(direction)).toBeLessThan(1e-12);
          // The corresponding world direction stays fixed; local coordinates counter-rotate with the hull.
          const local = new Vector3(dx * 0.6, 0, dz * 0.6);
          const core = contactAOCoverage(local.x, local.z, 0.4, 0.225, ao.softness);
          const swept = contactAOCastCoverage(local.x, local.z, 0.4, 0.225, ao.softness, [dx, dz], cast);
          if (direction.lengthSq()) {
            expect(core).toBe(0);
            expect(swept).toBeGreaterThan(0);
          }
          for (const share of [1, 0.4, 0]) {
            u.nodes.weatherSunShare.value = share;
            u.nodes.sceneSunShadow.value = 0.7;
            for (const point of [new Vector3(), local]) {
              const c = contactAOCoverage(point.x, point.z, 0.4, 0.225, ao.softness);
              const s = contactAOCastCoverage(point.x, point.z, 0.4, 0.225, ao.softness, [dx, dz], cast);
              expect(sampleWaterAlpha(twin, point)).toBeCloseTo(contactAOOpacity(c, s, options, share * 0.7), 6);
            }
          }
        }
      }
      registerContactAO(material, { ...options, cast: { ...cast, length: 0.5 } });
      u.scene.updateMatrixWorld(true);
      expect(twin.geometry).not.toBe(castQuad);
      registerContactAO(material, options);
      u.scene.updateMatrixWorld(true);
      expect(twin.geometry).toBe(castQuad);
      registerContactAO(material, ao);
      u.scene.updateMatrixWorld(true);
      expect(twin.geometry).toBe(legacyQuad);
    } finally {
      Object.assign(shadowShear, oldShear);
      geometry.dispose();
      u.nodes.dispose();
    }
  });

  it('honours a native footprint without an art-side cast, and restores the enhanced cast when that policy clears', () => {
    const geometry = new BoxGeometry(0.8, 0.25, 0.45);
    const up = new Vector3(-0.4, 1, 0).normalize();
    const u = unit({ height: () => 0, normal: (_x, _z, out) => out.copy(up) }, geometry);
    const options = {
      transmission: 0.5,
      softness: 0.07,
      cast: { transmission: 0.6, length: 0.25, spread: 2.5, fade: 0.6, shape: 'geometry' as const, stretch: 3 },
    };
    try {
      for (const t of [...u.body, ...u.turret])
        registerContactAO(t.source.material as MeshStandardNodeMaterial, options);
      u.root.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), up);
      setShadowContact(u.root, true, up, true, true);
      u.scene.updateMatrixWorld(true);
      expect(u.body.every((t) => t.contact && !t.ao && !t.castProjected && t.geometry === geometry)).toBe(true);
      expect(u.turret.every((t) => !t.visible && !t.castProjected)).toBe(true);
      setShadowContact(u.root, true, up, true);
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.ao).toEqual(options);
      expect(u.body.slice(1).every((t) => t.castProjected === options.cast || t.castProjected?.stretch === 3)).toBe(
        true,
      );
    } finally {
      geometry.dispose();
      u.nodes.dispose();
    }
  });

  it('casts every part as a sheared ground projection for a geometry cast, turning with the turret', () => {
    const geometry = new BoxGeometry(0.8, 0.25, 0.45);
    const u = unit(() => 0, geometry);
    const ao = { transmission: 0.5, softness: 0.07, offset: 0 };
    const cast = {
      transmission: 0.6,
      length: 0.25,
      spread: 2.5,
      fade: 0.6,
      shape: 'geometry' as const,
      stretch: 3,
      penumbra: 0.012,
    };
    const options = { ...ao, cast };
    try {
      for (const t of [...u.body, ...u.turret])
        registerContactAO(t.source.material as MeshStandardNodeMaterial, options);
      setShadowContact(u.root, true, undefined, true);
      u.root.rotation.y = 0.8;
      u.scene.updateMatrixWorld(true);
      const core = u.body[0]!;
      // Twin 0 of the body keeps the contact core only: the quad is not enlarged and nothing is swept.
      expect(core.ao).toEqual(options);
      expect(contactAOExtent(options)).toBe(ao.softness);
      expect(core.geometry.boundingBox!.max.x).toBeCloseTo(0.4 + ao.softness, 6);
      expect(sampleWaterAlpha(core, new Vector3())).toBeCloseTo(1 - ao.transmission ** 2.2, 6);
      expect(sampleWaterAlpha(core, new Vector3(0.4 + ao.softness, 0, 0))).toBeCloseTo(0, 6);
      expect(contactAOCastCoverage(0.5, 0, 0.4, 0.225, ao.softness, [1, 0], cast)).toBe(0);
      // Twins 1-4 of every part, turret included, draw the projection; the turret's twin 0 rests.
      expect(u.turret[0]!.visible).toBe(false);
      const projected = [...u.body.slice(1), ...u.turret.slice(1)];
      expect(projected.every((t) => t.visible && !t.ao && !t.contact)).toBe(true);
      for (const t of projected) expect(t.castProjected).toEqual(cast);
      const opacity = 1 - (1 - (1 - cast.transmission ** 2.2) * 0.7) ** (1 / 4);
      u.nodes.weatherSunShare.value = 1;
      u.nodes.sceneSunShadow.value = 0.7;
      expect(sampleWaterAlpha(u.body[1]!, new Vector3())).toBeCloseTo(opacity, 6);
      // A point h above the ground lands along the scene's shadow direction, stretched, offset by the scaled penumbra.
      const h = 0.25;
      for (const twin of u.body.slice(1)) {
        const copy = SHADOW_COPIES[twin.copyIndex]!;
        const top = new Vector3(0, h, 0).applyMatrix4(twin.source.matrixWorld);
        const landed = new Vector3(0, h, 0).applyMatrix4(twin.matrixWorld);
        const scale = cast.penumbra / SHADOW_PENUMBRA;
        expect(landed.x).toBeCloseTo(top.x + SHADOW_SHEAR_X * cast.stretch * h + copy.x * scale, 6);
        expect(landed.z).toBeCloseTo(top.z + SHADOW_SHEAR_Z * cast.stretch * h + copy.z * scale, 6);
        expect(landed.y).toBeCloseTo(SHADOW_LIFT + copy.lift, 6);
      }
      // The turret's projection follows the turret's own yaw.
      const turretTwin = u.turret[1]!;
      const tip = new Vector3(0.6, 0.3, 0);
      const before = tip.clone().applyMatrix4(turretTwin.matrixWorld);
      turretTwin.source.parent!.rotation.y += Math.PI / 2;
      u.scene.updateMatrixWorld(true);
      const after = tip.clone().applyMatrix4(turretTwin.matrixWorld);
      expect(after.distanceTo(before)).toBeGreaterThan(0.5);
      expect(after.y).toBeCloseTo(before.y, 6);
      // The default sweep shape returns to the single contact quad: turret twins rest again.
      for (const t of [...u.body, ...u.turret])
        registerContactAO(t.source.material as MeshStandardNodeMaterial, { ...ao, cast: { ...cast, shape: 'sweep' } });
      u.scene.updateMatrixWorld(true);
      expect(u.turret.every((t) => !t.visible)).toBe(true);
      expect(u.body.filter((t) => t.visible)).toHaveLength(1);
      expect(u.body.every((t) => !t.castProjected)).toBe(true);
    } finally {
      geometry.dispose();
      u.nodes.dispose();
    }
  });

  it('casts the projected hull at the building shadows darkness for a parts cast that matches the scene', () => {
    // Owner, live 2026-11-17: the Grizzlies' soft swept blob read as pasted on beside the crisp bus-stop shadow.
    const nodes = new AtmosphereNodes();
    const body = new BoxGeometry(0.8, 0.25, 0.45).translate(0, 0.125, 0);
    const turretGeometry = new BoxGeometry(0.3, 0.12, 0.26).translate(0, 0.31, 0);
    const barrelGeometry = new BoxGeometry(0.4, 0.04, 0.04).translate(0.3, 0.32, 0);
    const placed = instantiateVoxel(
      [
        { role: 'body', turretOffset: 0, geometry: body },
        { role: 'turret', turretOffset: 0, geometry: turretGeometry },
        { role: 'barrel', turretOffset: 0, geometry: barrelGeometry },
      ],
      new MeshStandardNodeMaterial(),
      nodes,
    );
    const scene = new Group();
    scene.add(placed.root);
    setShadowGround(scene, () => 0);
    const twins = placed.root.children.filter((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh);
    const core = twins.find((t) => t.source.parent === placed.root && t.copyIndex === 0)!;
    const ao = { transmission: 0.6, softness: 0.03, offset: 0 };
    const cast = {
      transmission: 0.6,
      length: 0.25,
      spread: 0,
      fade: 0,
      shape: 'parts' as const,
      penumbra: 0.02,
      blend: 0,
    };
    const use = (c: typeof cast & { scene?: boolean }) => {
      for (const t of twins) registerContactAO(t.source.material as MeshStandardNodeMaterial, { ...ao, cast: c });
      scene.updateMatrixWorld(true);
    };
    try {
      setShadowContact(placed.root, true, undefined, true);
      placed.root.rotation.y = 0.8;
      use(cast);
      expect(core.partsHullReach).toBe(0);
      use({ ...cast, scene: true });
      // The hull's cast reaches as far as its top projects along the engine shear (not the manifest's 0.25).
      const reach = 0.25 * Math.hypot(SHADOW_SHEAR_X, SHADOW_SHEAR_Z);
      expect(core.partsHullReach).toBeCloseTo(reach, 6);
      // The quad holds the whole projected hull and its edge.
      const d = core.aoDirection;
      const quad = core.geometry.boundingBox!;
      expect(quad.max.x - 0.4).toBeGreaterThanOrEqual(Math.abs(d.x) * reach + cast.penumbra - 1e-6);
      nodes.weatherSunShare.value = 1;
      nodes.sceneSunShadow.value = 0.7;
      // Just past the hull's footprint along the shadow direction: the cast alone, at the scene's SHP shadow
      // darkness (faithful look here: the engine's half shadow), not the manifest's transmission.
      const dir = new Vector3(d.x, 0, d.y).normalize();
      const edgeDistance = Math.min(0.4 / Math.abs(dir.x || 1e-9), 0.225 / Math.abs(dir.z || 1e-9));
      const inCast = dir.clone().multiplyScalar(edgeDistance + ao.softness + 0.3 * reach);
      const shp = sceneShpShadowOpacity(false, 1, 0.7);
      expect(sampleWaterAlpha(core, inCast)).toBeCloseTo(shp, 4);
      // Beyond the projected top: nothing (the old fixed 0.25 sweep reached here).
      const beyond = dir.clone().multiplyScalar(edgeDistance + reach + 0.08);
      expect(sampleWaterAlpha(core, beyond)).toBeCloseTo(0, 6);
      use({ ...cast });
      expect(sampleWaterAlpha(core, inCast)).toBeCloseTo((1 - cast.transmission ** 2.2) * 0.7, 4);
      expect(sampleWaterAlpha(core, beyond)).toBeGreaterThan(0.1);
    } finally {
      nodes.dispose();
    }
  });

  it('adds the turret and barrel as smooth projected shapes inside one contact quad for a parts cast', () => {
    const nodes = new AtmosphereNodes();
    const body = new BoxGeometry(0.8, 0.25, 0.45).translate(0, 0.125, 0);
    const turretGeometry = new BoxGeometry(0.3, 0.12, 0.26).translate(0, 0.31, 0);
    const barrelGeometry = new BoxGeometry(0.4, 0.04, 0.04).translate(0.3, 0.32, 0);
    const placed = instantiateVoxel(
      [
        { role: 'body', turretOffset: 0, geometry: body },
        { role: 'turret', turretOffset: 0, geometry: turretGeometry },
        { role: 'barrel', turretOffset: 0, geometry: barrelGeometry },
      ],
      new MeshStandardNodeMaterial(),
      nodes,
    );
    const scene = new Group();
    scene.add(placed.root);
    setShadowGround(scene, () => 0);
    const twins = placed.root.children.filter((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh);
    const core = twins.find((t) => t.source.parent === placed.root && t.copyIndex === 0)!;
    const ao = { transmission: 0.5, softness: 0.07, offset: 0 };
    const cast = {
      transmission: 0.6,
      length: 0.25,
      spread: 2.5,
      fade: 0.6,
      shape: 'parts' as const,
      penumbra: 0.025,
      barrel: 0.35,
    };
    const options = { ...ao, cast };
    try {
      for (const t of twins) registerContactAO(t.source.material as MeshStandardNodeMaterial, options);
      setShadowContact(placed.root, true, undefined, true);
      placed.root.rotation.y = 0.8;
      placed.turret!.rotation.y = Math.PI / 2;
      scene.updateMatrixWorld(true);
      // One quad draws everything: every other twin rests, so nothing darkens twice.
      expect(twins.filter((t) => t.visible)).toEqual([core]);
      expect(core.geometry.getAttribute('position').count).toBe(4);
      // The barrel's ends land along the scene's shadow direction, in the quad's local frame.
      const groundY = body.boundingBox!.min.y;
      const project = (v: Vector3): Vector3 => {
        const w = v.clone().applyMatrix4(placed.turret!.children[1]!.matrixWorld);
        const landed = new Vector3(w.x + SHADOW_SHEAR_X * (w.y - groundY), 0, w.z + SHADOW_SHEAR_Z * (w.y - groundY));
        // The drawn matrix is flat (no y column): invert its ground basis alone.
        const m = core.matrixWorld.elements;
        const det = m[0]! * m[10]! - m[8]! * m[2]!;
        const X = landed.x - m[12]!,
          Z = landed.z - m[14]!;
        return new Vector3((X * m[10]! - Z * m[8]!) / det, 0, (m[0]! * Z - m[2]! * X) / det);
      };
      const tip = project(new Vector3(0.5, 0.32, 0));
      expect(core.partsBarrel.z).toBeCloseTo(tip.x, 5);
      expect(core.partsBarrel.w).toBeCloseTo(tip.z, 5);
      expect(core.partsBarrelRadius).toBeCloseTo(0.02, 5);
      expect(core.partsTurretOn).toBe(true);
      // The quad grows to hold the sideways barrel and its edge.
      const quad = core.geometry.boundingBox!;
      expect(quad.max.z).toBeGreaterThan(Math.max(tip.z, -tip.z) + 0.02);
      expect(quad.min.z).toBeLessThan(-(Math.max(tip.z, -tip.z) + 0.02));
      nodes.weatherSunShare.value = 1;
      nodes.sceneSunShadow.value = 0.7;
      const parts: ContactAOParts = {
        turret: core.partsTurret.toArray() as [number, number, number, number],
        turretBox: core.partsTurretBox.toArray() as [number, number, number, number],
        barrel: core.partsBarrel.toArray() as [number, number, number, number],
        barrelRadius: core.partsBarrelRadius,
      };
      const expected = (x: number, z: number): number => {
        const sweep = contactAOCastCoverage(
          x,
          z,
          0.4,
          0.225,
          ao.softness,
          [core.aoDirection.x, core.aoDirection.y],
          cast,
        );
        return contactAOPartsOpacity(
          contactAOCoverage(x, z, 0.4, 0.225, ao.softness),
          sweep,
          contactAOPartsCoverage(x, z, parts, cast.penumbra),
          options,
          0.7,
        );
      };
      // Near the barrel's tip, off the hull: the barrel line alone, at its own (denser) darkness.
      const near = new Vector3(tip.x - core.partsBarrel.z + core.partsBarrel.x, 0, tip.z).lerp(tip, 0.8);
      const line = sampleWaterAlpha(core, near);
      expect(line).toBeCloseTo(expected(near.x, near.z), 6);
      expect(line).toBeCloseTo((1 - cast.barrel ** 2.2) * 0.7, 2);
      // Smooth edge: half way out of the capsule edge it is about half, and gone one edge width out.
      const across = new Vector3(-(tip.z - core.partsBarrel.y), 0, tip.x - core.partsBarrel.x).normalize();
      const at = (d: number) =>
        sampleWaterAlpha(core, near.clone().addScaledVector(across, core.partsBarrelRadius + d));
      expect(at(0)).toBeCloseTo(line / 2, 2);
      expect(at(cast.penumbra)).toBeCloseTo(0, 6);
      // Where hull sweep and barrel overlap, the stronger darkens once (never their composition).
      for (const p of [new Vector3(0.1, 0, 0.05), new Vector3(0.3, 0, -0.1), new Vector3(0.45, 0, 0.2)])
        expect(sampleWaterAlpha(core, p)).toBeCloseTo(expected(p.x, p.z), 6);
      // The barrel's shadow turns with the turret.
      placed.turret!.rotation.y = 0;
      scene.updateMatrixWorld(true);
      expect(Math.hypot(core.partsBarrel.z - tip.x, core.partsBarrel.w - tip.z)).toBeGreaterThan(0.3);
      expect(sampleWaterAlpha(core, near)).toBeLessThan(line / 10);
      // 'blend': turret and barrel take the hull cast's own edge, fade and darkness, joining it as one shadow.
      const blended = { ...cast, blend: true };
      for (const t of twins) registerContactAO(t.source.material as MeshStandardNodeMaterial, { ...ao, cast: blended });
      placed.turret!.rotation.y = Math.PI / 2;
      scene.updateMatrixWorld(true);
      const blendParts: ContactAOParts = {
        turret: core.partsTurret.toArray() as [number, number, number, number],
        turretBox: core.partsTurretBox.toArray() as [number, number, number, number],
        barrel: core.partsBarrel.toArray() as [number, number, number, number],
        barrelRadius: core.partsBarrelRadius,
      };
      const blendOptions = { ...ao, cast: blended };
      const blendExpected = (x: number, z: number): number =>
        contactAOPartsOpacity(
          contactAOCoverage(x, z, 0.4, 0.225, ao.softness),
          contactAOCastCoverage(x, z, 0.4, 0.225, ao.softness, [core.aoDirection.x, core.aoDirection.y], blended),
          contactAOPartsCoverage(x, z, blendParts, cast.penumbra, {
            hx: 0.4,
            hz: 0.225,
            softness: ao.softness,
            cast: blended,
            direction: [core.aoDirection.x, core.aoDirection.y],
          }),
          blendOptions,
          0.7,
        );
      const blendLine = sampleWaterAlpha(core, near);
      expect(blendLine).toBeCloseTo(blendExpected(near.x, near.z), 5);
      // Never darker than the hull cast's own full strength, and lighter than the dense barrel line.
      expect(blendLine).toBeLessThanOrEqual((1 - cast.transmission ** 2.2) * 0.7 + 1e-6);
      expect(blendLine).toBeLessThan(line);
      // The edge is the hull's soft outward falloff, far wider than the narrow penumbra.
      const blendAt = (d: number) =>
        sampleWaterAlpha(core, near.clone().addScaledVector(across, core.partsBarrelRadius + d));
      expect(blendAt(cast.penumbra)).toBeGreaterThan(blendLine * 0.5);
      for (const p of [new Vector3(0.1, 0, 0.05), new Vector3(0.3, 0, -0.1), new Vector3(0.45, 0, 0.2), near])
        expect(sampleWaterAlpha(core, p)).toBeCloseTo(blendExpected(p.x, p.z), 5);
      // A fractional 'blend' sits between the separate line and the whole sweep profile: a soft shadow that still
      // reaches the barrel's tip, darker there than the fully blended one and lighter than the dense line.
      const half = { ...cast, blend: 0.5 };
      for (const t of twins) registerContactAO(t.source.material as MeshStandardNodeMaterial, { ...ao, cast: half });
      scene.updateMatrixWorld(true);
      const halfExpected = (x: number, z: number): number =>
        contactAOPartsOpacity(
          contactAOCoverage(x, z, 0.4, 0.225, ao.softness),
          contactAOCastCoverage(x, z, 0.4, 0.225, ao.softness, [core.aoDirection.x, core.aoDirection.y], half),
          contactAOPartsCoverage(x, z, blendParts, cast.penumbra, {
            hx: 0.4,
            hz: 0.225,
            softness: ao.softness,
            cast: half,
            direction: [core.aoDirection.x, core.aoDirection.y],
          }),
          { ...ao, cast: half },
          0.7,
        );
      const halfLine = sampleWaterAlpha(core, near);
      expect(halfLine).toBeCloseTo(halfExpected(near.x, near.z), 5);
      expect(halfLine).toBeGreaterThan(blendLine);
      expect(halfLine).toBeLessThan(line);
      expect(contactAOBarrelTransmission(half)).toBeCloseTo((cast.barrel + cast.transmission) / 2, 9);
      // Its edge is wider than the separate line's and narrower than the sweep's.
      const halfAt = (d: number) =>
        sampleWaterAlpha(core, near.clone().addScaledVector(across, core.partsBarrelRadius + d));
      expect(halfAt(cast.penumbra)).toBeGreaterThan(0.05 * halfLine);
      for (const p of [new Vector3(0.1, 0, 0.05), new Vector3(0.3, 0, -0.1), new Vector3(0.45, 0, 0.2), near])
        expect(sampleWaterAlpha(core, p)).toBeCloseTo(halfExpected(p.x, p.z), 5);
      // The two ends are the existing profiles exactly.
      expect(contactAOBlendAmount({ ...cast, blend: true })).toBe(1);
      expect(contactAOBlendAmount({ ...cast, blend: false })).toBe(0);
      expect(contactAOBlendAmount(cast)).toBe(0);
      for (const [x, z] of [
        [near.x, near.z],
        [0.3, -0.1],
      ] as const) {
        const edgeOf = (b: boolean | number) =>
          contactAOPartsCoverage(x, z, blendParts, cast.penumbra, {
            hx: 0.4,
            hz: 0.225,
            softness: ao.softness,
            cast: { ...cast, blend: b },
            direction: [core.aoDirection.x, core.aoDirection.y],
          });
        expect(edgeOf(1)).toEqual(edgeOf(true));
        expect(edgeOf(0)).toEqual(contactAOPartsCoverage(x, z, blendParts, cast.penumbra));
      }
      // A sweep cast keeps the earlier stack: no turret or barrel shapes.
      for (const t of twins)
        registerContactAO(t.source.material as MeshStandardNodeMaterial, { ...ao, cast: { ...cast, shape: 'sweep' } });
      scene.updateMatrixWorld(true);
      expect(core.partsExtent).toBe(0);
      expect(sampleWaterAlpha(core, near)).toBeCloseTo(0, 6);
    } finally {
      for (const g of [body, turretGeometry, barrelGeometry]) g.dispose();
      nodes.dispose();
    }
  });

  it('enables configured placed-scene units only at ground height, respecting an explicit host opt-out', () => {
    const u = unit(() => 0, new BoxGeometry(0.8, 0.2, 0.45));
    try {
      registerContactAO(u.body[0]!.source.material as MeshStandardNodeMaterial, {
        transmission: 0.6,
        softness: 0.055,
        offset: 0.4,
      });
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.ao?.transmission).toBe(0.6);
      u.root.position.y = 1;
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.ao).toBeUndefined();
      expect(u.body[0]!.airborne).toBe(true);
      u.root.position.y = 0;
      setShadowContact(u.root, false);
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.ao).toBeUndefined();
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.ao?.transmission).toBe(0.6);
    } finally {
      u.nodes.dispose();
    }
  });

  it.each([
    { softness: 0.055, offset: 0.4 },
    { softness: 0.075, offset: 0.75 },
  ])('retains the bridge and tilted-ground depth plane for a soft footprint %j', ({ softness, offset }) => {
    const u = unit(
      { height: (x) => x * 0.12, normal: (_x, _z, out) => out.set(-0.12, 1, 0).normalize() },
      new BoxGeometry(0.8, 0.2, 0.45),
    );
    try {
      registerContactAO(u.body[0]!.source.material as MeshStandardNodeMaterial, {
        transmission: 0.6,
        softness,
        offset,
      });
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.planeNormal.x).toBeLessThan(0);
      expect(sampleWaterAlpha(u.body[0]!, new Vector3())).toBeCloseTo(1 - 0.6 ** 2.2, 12);
      expect(sampleWaterAlpha(u.body[0]!, new Vector3(0.4 + softness, 0, 0))).toBeCloseTo(0, 12);
      const displacement = new Vector3().applyMatrix4(u.body[0]!.matrixWorld).sub(u.root.position);
      expect(displacement.dot(RIGHT) * PIXELS_PER_CELL_EDGE).toBeCloseTo(CONTACT_SHADOW_OFFSET_PX * offset, 10);
      expect(u.body[0]!.planeConstant).toBeGreaterThan(SHADOW_LIFT);
      u.root.position.y = 2;
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.planeNormal.toArray()).toEqual([0, 1, 0]);
      const softPlane = u.body[0]!.planeConstant;
      registerContactAO(u.body[0]!.source.material as MeshStandardNodeMaterial);
      u.scene.updateMatrixWorld(true);
      expect(softPlane).toBeCloseTo(u.body[0]!.planeConstant, 12);
    } finally {
      u.nodes.dispose();
    }
  });

  it('draws the body footprint through the unit origin, three engine pixels to the right, without shear', () => {
    const g = 0.4;
    const u = unit(() => g);
    try {
      u.root.position.set(10, g, 20);
      u.root.rotation.y = 0.7;
      u.scene.updateMatrixWorld(true);
      const sheared = u.body[0]!.matrixWorld.clone();
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      const twin = u.body[0]!;
      const centre = new Vector3().applyMatrix4(twin.matrixWorld);
      const offset = centre.clone().sub(u.root.position);
      expect(offset.x).toBeCloseTo(CONTACT_SHADOW_OFFSET, 12);
      expect(offset.y).toBeCloseTo(0, 12);
      expect(offset.z).toBeCloseTo(-CONTACT_SHADOW_OFFSET, 12);
      expect(offset.dot(RIGHT) * PIXELS_PER_CELL_EDGE).toBeCloseTo(CONTACT_SHADOW_OFFSET_PX, 10);
      expect(offset.dot(SCREEN_UP)).toBeCloseTo(0, 12);
      // Every height of the body lands on its own footprint: a hull point and one above it draw at the same place.
      for (const height of [0, 0.3, 0.9]) {
        const p = new Vector3(0.6, height, -0.2).applyMatrix4(twin.matrixWorld);
        const footprint = new Vector3(0.6, 0, -0.2).applyAxisAngle(new Vector3(0, 1, 0), 0.7);
        expect(p.distanceTo(u.root.position.clone().add(offset).add(footprint))).toBeLessThan(1e-12);
      }
      // The sheared projection threw the same point further with its height; the footprint does not grow.
      const top = new Vector3(0.6, 0.9, -0.2);
      expect(top.clone().applyMatrix4(sheared).x - top.clone().applyMatrix4(twin.matrixWorld).x).toBeGreaterThan(0.3);
      expect(twin.planeNormal.toArray()).toEqual([0, 1, 0]);
      expect(twin.planeConstant).toBeCloseTo(g + SHADOW_LIFT, 12);
      // Turret and barrel cast nothing; the five body layers keep a penumbra of about half an engine pixel.
      expect(u.body.map((t) => t.visible)).toEqual([true, true, true, true, true]);
      expect(u.turret.some((t) => t.visible)).toBe(false);
      const scale = CONTACT_SHADOW_PENUMBRA / SHADOW_PENUMBRA;
      expect(CONTACT_SHADOW_PENUMBRA * PIXELS_PER_CELL_EDGE).toBeLessThan(0.75);
      for (const copy of u.body) {
        const c = SHADOW_COPIES[copy.copyIndex]!;
        const p = new Vector3().applyMatrix4(copy.matrixWorld).sub(centre);
        expect(p.x).toBeCloseTo(c.x * scale, 12);
        expect(p.y).toBeCloseTo(0, 12);
        expect(p.z).toBeCloseTo(c.z * scale, 12);
        expect(copy.planeConstant).toBeCloseTo(g + SHADOW_LIFT + c.lift, 12);
      }
      // Leaving the ground (or losing the contact) restores the ordinary projection and the turret's shadow.
      setShadowContact(u.root, false);
      u.scene.updateMatrixWorld(true);
      expect(twin.matrixWorld.elements).toEqual(sheared.elements);
      expect(u.turret.every((t) => t.visible)).toBe(true);
    } finally {
      u.nodes.dispose();
    }
  });

  it('lays the footprint in the plane of a tilted body and keeps the screen offset on a ramp', () => {
    // Ground rising towards +x by 0.4 per cell; the game tilts the body more steeply than that.
    const slope = new Vector3(-0.4, 1, 0).normalize();
    const u = unit({ height: (x) => 0.4 * (x - 10), normal: (_x, _z, out) => out.copy(slope) });
    try {
      const bodyUp = new Vector3(-0.4896, 0.872, 0).normalize();
      u.root.position.set(10, 0, 20);
      u.root.rotation.y = -1.1;
      (u.root as VoxelUnit).setSurfaceUp(bodyUp);
      setShadowContact(u.root, true, bodyUp);
      u.scene.updateMatrixWorld(true);
      const twin = u.body[0]!;
      const origin = u.root.position;
      const centre = new Vector3().applyMatrix4(twin.matrixWorld);
      const offset = centre.clone().sub(origin);
      // In the body's plane, and on screen exactly three pixels to the right of the draw point.
      expect(offset.dot(bodyUp)).toBeCloseTo(0, 12);
      expect(offset.dot(RIGHT) * PIXELS_PER_CELL_EDGE).toBeCloseTo(CONTACT_SHADOW_OFFSET_PX, 10);
      expect(offset.dot(SCREEN_UP)).toBeCloseTo(0, 12);
      // The footprint is the body's own outline in that plane: same axes as the drawn body, no height.
      const rotation = new Matrix4().extractRotation(u.root.matrixWorld);
      for (const local of [new Vector3(0.6, 0, -0.2), new Vector3(-0.3, 0.8, 0.5)]) {
        const p = local.clone().applyMatrix4(twin.matrixWorld);
        const flat = new Vector3(local.x, 0, local.z).applyMatrix4(rotation);
        expect(p.distanceTo(centre.clone().add(flat))).toBeLessThan(1e-12);
        expect(p.clone().sub(origin).dot(bodyUp)).toBeCloseTo(0, 12);
      }
      // Depth follows the terrain the unit stands on, not the steeper body plane.
      expect(twin.planeNormal.distanceTo(slope)).toBeLessThan(1e-12);
      expect(twin.planeConstant).toBeCloseTo(slope.dot(origin) + SHADOW_LIFT, 12);
      // A body the game keeps level (no plane passed) still lays its footprint on the slope under it.
      (u.root as VoxelUnit).setSurfaceUp(new Vector3(0, 1, 0));
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      const level = new Vector3(0.6, 0.5, -0.2).applyMatrix4(twin.matrixWorld).sub(origin);
      expect(level.dot(slope)).toBeCloseTo(0, 12);
      expect(new Vector3().applyMatrix4(twin.matrixWorld).sub(origin).dot(RIGHT) * PIXELS_PER_CELL_EDGE).toBeCloseTo(
        CONTACT_SHADOW_OFFSET_PX,
        10,
      );
    } finally {
      u.nodes.dispose();
    }
  });

  it('darkens like the engine whatever the look does to other shadows, with a crisp edge', () => {
    const u = unit(() => 0);
    const look = spriteLookFor(u.nodes);
    const frame = new NodeFrame();
    const composed = (twin: VoxelShadowMesh) => {
      const opacity = (twin.material as MeshBasicNodeMaterial).opacityNode!;
      frame.object = twin;
      opacity.update(frame);
      return 1 - (1 - (opacity as unknown as { value: number }).value) ** SHADOW_COPIES.length;
    };
    try {
      // The enhanced look darkens ordinary shadows by 1.15; the engine halves the ground under a vehicle.
      look.enabled.value = 1;
      look.shadowDarkness.value = 1.15;
      u.root.position.set(1, 0, 2);
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      const twin = u.body[0]!;
      expect(twin.contact).toBe(true);
      expect(CONTACT_SHADOW_OPACITY).toBe(ENGINE_SHADOW_OPACITY);
      expect(composed(twin)).toBeCloseTo(CONTACT_SHADOW_OPACITY, 14);
      // Displayed brightness of the ground under it: half, as in the original's frozen frames.
      expect((1 - composed(twin)) ** (1 / 2.2)).toBeCloseTo(0.5, 12);
      // The same twin without its contact footprint (sheared projection) follows the look again.
      setShadowContact(u.root, false);
      u.scene.updateMatrixWorld(true);
      expect(twin.contact).toBe(false);
      expect(twin.airborne).toBe(false);
      expect(composed(twin)).toBeCloseTo(Math.min(SHADOW_OPACITY * 1.15, 0.9), 14);
      // In flight (a Black Eagle at the standard 1500 leptons) it keeps the engine's half shadow: the look's darkness
      // put the original's 0.42-0.49 of the water beside the shadow at 0.29.
      u.root.position.set(1, AIRBORNE_SHADOW_HALF, 2);
      u.scene.updateMatrixWorld(true);
      expect(twin.airborne).toBe(true);
      expect(composed(twin)).toBeCloseTo(SHADOW_OPACITY, 14);
      expect((1 - composed(twin)) ** (1 / 2.2)).toBeCloseTo(0.5, 12);
      // Landing again restores the look.
      u.root.position.set(1, 0, 2);
      u.scene.updateMatrixWorld(true);
      expect(twin.airborne).toBe(false);
      expect(composed(twin)).toBeCloseTo(Math.min(SHADOW_OPACITY * 1.15, 0.9), 14);
      // A turret twin never draws a contact footprint.
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      expect(u.turret.every((t) => !t.contact)).toBe(true);
      // The edge is anti-aliasing only: the three-pixel band must not grow a visible rim.
      expect(CONTACT_SHADOW_PENUMBRA * PIXELS_PER_CELL_EDGE).toBeLessThan(0.25);
      expect(CONTACT_SHADOW_PENUMBRA).toBeGreaterThan(0);
    } finally {
      u.nodes.dispose();
    }
  });

  it('lays a vehicle footprint on the bottom face of the body bounds, level and tilted', () => {
    // A body whose lowest face is 0.1 below its origin (the Chrono Miner's is four voxels below) and 0.3 above it.
    const body = new BoxGeometry(1, 0.4, 0.6).translate(0, 0.1, 0);
    const u = unit(() => 0, body);
    try {
      u.root.position.set(5, 0, 7);
      u.root.rotation.y = 0.4;
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      const twin = u.body[0]!;
      const origin = u.root.position;
      // Without the option the plane passes through the origin, as for landed aircraft.
      expect(new Vector3(0.3, 0.2, 0.1).applyMatrix4(twin.matrixWorld).y).toBeCloseTo(0, 12);
      setShadowContact(u.root, true, undefined, true);
      u.scene.updateMatrixWorld(true);
      const through = new Vector3().applyMatrix4(twin.matrixWorld).sub(origin);
      // (Bounds come from single-precision vertices.)
      expect(through.y).toBeCloseTo(-0.1, 6);
      expect(through.x).toBeCloseTo(CONTACT_SHADOW_OFFSET, 12);
      expect(through.z).toBeCloseTo(-CONTACT_SHADOW_OFFSET, 12);
      for (const height of [-0.1, 0.1, 0.3])
        expect(new Vector3(0.3, height, 0.1).applyMatrix4(twin.matrixWorld).y).toBeCloseTo(-0.1, 6);
      // The analytic depth still follows the ground the unit stands on.
      expect(twin.planeConstant).toBeCloseTo(SHADOW_LIFT, 12);
      // Tilted with the body: the same distance along the body's own up axis.
      const bodyUp = new Vector3(-0.4896, 0.872, 0).normalize();
      (u.root as VoxelUnit).setSurfaceUp(bodyUp);
      setShadowContact(u.root, true, bodyUp, true);
      u.scene.updateMatrixWorld(true);
      for (const local of [new Vector3(0.3, 0.3, 0.1), new Vector3(-0.4, -0.1, -0.2)]) {
        const p = local.clone().applyMatrix4(twin.matrixWorld).sub(origin);
        expect(p.dot(bodyUp)).toBeCloseTo(-0.1, 6);
      }
      // An empty body (no bounds) keeps the origin plane.
      const empty = unit(() => 0);
      try {
        setShadowContact(empty.root, true, undefined, true);
        empty.scene.updateMatrixWorld(true);
        expect(new Vector3(0.3, 0.2, 0.1).applyMatrix4(empty.body[0]!.matrixWorld).y).toBeCloseTo(0, 12);
      } finally {
        empty.nodes.dispose();
      }
    } finally {
      body.dispose();
      u.nodes.dispose();
    }
  });

  it('raises the depth plane over the ground under the footprint where a ramp begins, never on level ground', () => {
    // Level up to x = 10, then rising 0.4 per cell: a unit just onto the ramp has half its footprint over the flat.
    const height = (x: number) => Math.max(0, 0.4 * (x - 10));
    const slope = new Vector3(-0.4, 1, 0).normalize();
    const body = new BoxGeometry(1, 0.4, 0.6);
    const u = unit({ height, normal: (x, _z, out) => (x > 10 ? out.copy(slope) : out.set(0, 1, 0)) }, body);
    try {
      u.root.position.set(10.2, height(10.2), 20);
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      const origin = u.root.position;
      // The slope's plane through the origin runs 0.4 * 0.2 below the flat ground at x = 10 and further below
      // behind it; the footprint's rear edge is half a body length (projected onto the slope) behind the origin.
      const rear = new Vector3(-0.5, 0, 0).applyMatrix4(u.body[0]!.matrixWorld);
      const planeAtRear = origin.y + 0.4 * (rear.x - origin.x);
      const expected = height(rear.x) - planeAtRear + CONTACT_SLOPE_MARGIN;
      expect(expected).toBeGreaterThan(CONTACT_SLOPE_MARGIN + 0.05);
      for (const copy of u.body) {
        const c = SHADOW_COPIES[copy.copyIndex]!;
        expect(copy.planeNormal.distanceTo(slope)).toBeLessThan(1e-12);
        expect(copy.planeConstant).toBeCloseTo(slope.dot(origin) + SHADOW_LIFT + c.lift + expected * slope.y, 6);
      }
      // The lifted plane is nowhere under the ground beneath the footprint.
      for (const x of [-0.5, 0, 0.5])
        for (const z of [-0.3, 0, 0.3]) {
          const p = new Vector3(x, 0, z).applyMatrix4(u.body[0]!.matrixWorld);
          const plane = (u.body[0]!.planeConstant - SHADOW_LIFT - slope.x * p.x - slope.z * p.z) / slope.y;
          expect(plane).toBeGreaterThanOrEqual(height(p.x) - 1e-9);
        }
      // Mid-ramp the plane is the ground: only the corner-ramp margin is added. A cliff next to the unit is capped.
      u.root.position.set(13, height(13), 20);
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.planeConstant).toBeCloseTo(
        slope.dot(u.root.position) + SHADOW_LIFT + CONTACT_SLOPE_MARGIN * slope.y,
        6,
      );
      const cliff = unit({ height: (x) => (x > 5.3 ? 4 : 0) }, new BoxGeometry(1, 0.4, 0.6));
      try {
        cliff.root.position.set(5, 0, 5);
        setShadowContact(cliff.root, true);
        cliff.scene.updateMatrixWorld(true);
        expect(cliff.body[0]!.planeConstant).toBeCloseTo(SHADOW_LIFT + CONTACT_CLEARANCE_MAX, 9);
      } finally {
        cliff.nodes.dispose();
      }
      // Level ground: exactly the plane of before.
      const level = unit(() => 0.4, new BoxGeometry(1, 0.4, 0.6));
      try {
        level.root.position.set(3, 0.4, 4);
        setShadowContact(level.root, true);
        level.scene.updateMatrixWorld(true);
        for (const copy of level.body)
          expect(copy.planeConstant).toBeCloseTo(0.4 + SHADOW_LIFT + SHADOW_COPIES[copy.copyIndex]!.lift, 12);
      } finally {
        level.nodes.dispose();
      }
    } finally {
      body.dispose();
      u.nodes.dispose();
    }
  });

  it('keeps the water contact, flight and physical-origin rules ahead of a ground contact', () => {
    let water: number | undefined;
    const u = unit({ height: () => 0, waterHeight: () => water });
    try {
      u.root.position.set(3, 0, 4);
      setShadowContact(u.root, true);
      u.scene.updateMatrixWorld(true);
      const contact = u.body[0]!.matrixWorld.clone();
      water = 0;
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.onWater).toBe(true);
      expect(u.turret.every((t) => t.visible)).toBe(true);
      expect(new Vector3(0.5, 0.7, 0).applyMatrix4(u.body[0]!.matrixWorld).x).toBeCloseTo(3.5, 12);
      water = undefined;
      const physical = new Vector3(3, 2, 4);
      setShadowOrigin(u.root, physical);
      u.scene.updateMatrixWorld(true);
      expect(new Vector3().applyMatrix4(u.body[0]!.matrixWorld).x).toBeCloseTo(3 + SHADOW_SHEAR_X * 2, 12);
      expect(u.turret.every((t) => t.visible)).toBe(true);
      setShadowOrigin(u.root);
      u.scene.updateMatrixWorld(true);
      expect(u.body[0]!.matrixWorld.elements).toEqual(contact.elements);
      // A bridge deck: the unit stands above the registered ground, so the footprint stays level at its own origin.
      u.root.position.set(3, 1.6, 4);
      u.scene.updateMatrixWorld(true);
      const deck = new Vector3(0.4, 0.3, 0.1).applyMatrix4(u.body[0]!.matrixWorld);
      expect(deck.y).toBeCloseTo(1.6, 12);
      expect(deck.x).toBeCloseTo(3.4 + CONTACT_SHADOW_OFFSET, 12);
      expect(u.body[0]!.planeConstant).toBeCloseTo(1.6 + SHADOW_LIFT, 12);
    } finally {
      u.nodes.dispose();
    }
  });
});

describe('voxel unit body tilt', () => {
  it("uses the host's up vector when one is given and the registered ground otherwise", () => {
    const slope = new Vector3(-0.4, 1, 0).normalize();
    const scene = new Group();
    const root = new VoxelUnit();
    scene.add(root);
    setShadowGround(scene, { height: (x) => 0.4 * x, normal: (_x, _z, out) => out.copy(slope) });
    root.position.set(2, 0.8, 5);
    root.rotation.y = 0.9;
    const up = () => new Vector3().setFromMatrixColumn(root.matrixWorld, 1);
    scene.updateMatrixWorld(true);
    expect(up().distanceTo(slope)).toBeLessThan(1e-12);
    const native = new Vector3(-0.4896, 0.872, 0).normalize();
    root.setSurfaceUp(native);
    native.set(9, 9, 9);
    scene.updateMatrixWorld(true);
    expect(up().distanceTo(new Vector3(-0.4896, 0.872, 0).normalize())).toBeLessThan(1e-12);
    // The yaw is applied first, as the engine multiplies its ramp matrix onto the facing rotation.
    const nose = new Vector3().setFromMatrixColumn(root.matrixWorld, 0);
    const expected = new Vector3(1, 0, 0)
      .applyAxisAngle(new Vector3(0, 1, 0), 0.9)
      .applyQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), up()));
    expect(nose.distanceTo(expected)).toBeLessThan(1e-12);
    // A locomotor that never tilts stays level on the same slope, also away from the registered ground height.
    root.setSurfaceUp(new Vector3(0, 1, 0));
    scene.updateMatrixWorld(true);
    expect(up().toArray()).toEqual([0, 1, 0]);
    root.setSurfaceUp(null);
    root.position.y = 0.8 + 0.2;
    scene.updateMatrixWorld(true);
    expect(up().toArray()).toEqual([0, 1, 0]);
    root.position.y = 0.8;
    scene.updateMatrixWorld(true);
    expect(up().distanceTo(slope)).toBeLessThan(1e-12);
  });
});

describe('voxel contact penumbra', () => {
  it('composes the actual material layers to faithful/enhanced darkness, including the cap and hard mode', () => {
    const nodes = new AtmosphereNodes();
    const look = spriteLookFor(nodes);
    const opacity = voxelShadowMaterial(nodes).opacityNode!;
    const frame = new NodeFrame();
    try {
      for (const enabled of [0, 1]) {
        look.enabled.value = enabled;
        for (const multiplier of [0.8, 1, 1.15, 2]) {
          look.shadowDarkness.value = multiplier;
          const target = enabled && multiplier !== 1 ? Math.min(SHADOW_OPACITY * multiplier, 0.9) : SHADOW_OPACITY;
          for (const soft of [false, true]) {
            voxelShadowFor(nodes).soft = soft;
            opacity.update(frame);
            const copies = soft ? SHADOW_COPIES.length : 1;
            const alpha = (opacity as unknown as { value: number }).value;
            expect(alpha).toBe(shadowCopyOpacity(target, copies));
            expect(1 - (1 - alpha) ** copies).toBeCloseTo(target, 14);
            if (soft) expect(alpha).toBeLessThan(target);
          }
        }
      }
    } finally {
      nodes.dispose();
    }
  });

  it('bounds draw cost, uses symmetric world offsets and separates every lifted depth layer', () => {
    expect(SHADOW_COPIES).toHaveLength(5);
    expect(SHADOW_COPIES[0]).toEqual({ x: 0, z: 0, lift: 0 });
    expect(SHADOW_PENUMBRA).toBeGreaterThanOrEqual(0.03);
    expect(SHADOW_PENUMBRA).toBeLessThanOrEqual(0.05);
    expect(SHADOW_COPIES.reduce((sum, c) => sum + c.x, 0)).toBe(0);
    expect(SHADOW_COPIES.reduce((sum, c) => sum + c.z, 0)).toBe(0);
    const iso = new IsoCamera();
    iso.zoom = 2;
    iso.resize(800, 600);
    iso.update();
    const centre = new Vector3().project(iso.camera);
    for (let i = 1; i < SHADOW_COPIES.length; i++) {
      const copy = SHADOW_COPIES[i]!;
      expect(SHADOW_COPIES.some((c) => c.x === -copy.x && c.z === -copy.z)).toBe(true);
      expect(Math.hypot(copy.x, copy.z)).toBe(SHADOW_PENUMBRA);
      const projected = new Vector3(copy.x, 0, copy.z).project(iso.camera).sub(centre);
      expect(Math.hypot(projected.x * 400, projected.y * 300)).toBeGreaterThan(2);
      expect(Math.hypot(projected.x * 400, projected.y * 300)).toBeLessThan(4);
      const increment = copy.lift - SHADOW_COPIES[i - 1]!.lift;
      expect(increment).toBeCloseTo(SHADOW_COPY_LIFT, 14);
      expect(increment).toBeGreaterThan((iso.camera.far - iso.camera.near) / SHADOW_DEPTH_STEPS);
    }
  });

  it.each([0, AIRBORNE_SHADOW_HALF])(
    'shares geometry/materials and preserves ground, flight and physical-origin projection for all copies (height %s)',
    (height) => {
      const nodes = new AtmosphereNodes();
      const otherNodes = new AtmosphereNodes();
      const scene = new Group();
      const geometry = new BufferGeometry();
      const material = new MeshStandardNodeMaterial();
      const unit = instantiateVoxel(
        [
          { role: 'body', turretOffset: 0, geometry },
          { role: 'turret', turretOffset: 0.2, geometry },
        ],
        material,
        nodes,
      );
      unit.root.position.set(10, 0.4 + height, 20);
      unit.root.rotation.y = 0.7;
      unit.turret!.rotation.y = -0.4;
      scene.add(unit.root);
      const twins = unit.root.children.filter((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh);
      expect(twins).toHaveLength(2 * SHADOW_COPIES.length);
      try {
        for (const normal of [new Vector3(0, 1, 0), new Vector3(0.2, 1, -0.1).normalize()]) {
          setShadowGround(scene, { height: () => 0.4, normal: (_x, _z, out) => out.copy(normal) });
          for (const physical of [undefined, new Vector3(8, 0.9, 18)]) {
            setShadowOrigin(unit.root, physical);
            scene.updateMatrixWorld(true);
            for (const twin of twins) {
              const centre = twins.find((t) => t.source === twin.source && t.copyIndex === 0)!;
              const copy = SHADOW_COPIES[twin.copyIndex]!;
              const n = twin.planeNormal;
              const offset = new Vector3(copy.x, -(n.x * copy.x + n.z * copy.z) / n.y, copy.z).addScaledVector(
                n,
                copy.lift,
              );
              const local = new Vector3(0.6, 0.3, -0.2);
              const p = local.clone().applyMatrix4(twin.matrixWorld);
              expect(p.distanceTo(local.applyMatrix4(centre.matrixWorld).add(offset))).toBeLessThan(1e-12);
              expect(n.dot(p)).toBeCloseTo(twin.planeConstant, 12);
              expect(twin.geometry).toBe(geometry);
              expect(twin.material).toBe(voxelShadowMaterial(nodes));
              const sameLayer = twins.filter((t) => t.copyIndex === twin.copyIndex);
              expect(sameLayer[0]!.planeConstant).toBe(sameLayer[1]!.planeConstant);
              if (twin.copyIndex) expect(twin.renderOrder).toBeGreaterThan(centre.renderOrder);
              expect(twin.visible).toBe(true);
            }
          }
        }
        voxelShadowFor(nodes).soft = false;
        scene.updateMatrixWorld(true);
        expect(twins.filter((t) => t.visible)).toHaveLength(2);
        expect(twins.every((t) => t.visible === (t.copyIndex === 0))).toBe(true);
        expect(voxelShadowFor(otherNodes).soft).toBe(true);
        voxelShadowFor(nodes).soft = true;
        scene.updateMatrixWorld(true);
        expect(twins.every((t) => t.visible)).toBe(true);
      } finally {
        geometry.dispose();
        material.dispose();
        nodes.dispose();
        otherNodes.dispose();
      }
    },
  );
});

describe('analytic voxel shadow depth', () => {
  it.each([WebGLCoordinateSystem, WebGPUCoordinateSystem])(
    'matches flat/ramp depth across targets and camera zoom, covering every 4x MSAA sample (coordinate system %s)',
    (coordinateSystem) => {
      const iso = new IsoCamera();
      iso.camera.coordinateSystem = coordinateSystem;
      iso.target.set(10, 0.4, 20);
      const out = new Vector4();
      for (const zoom of [1, 2, 3]) {
        iso.zoom = zoom;
        iso.resize(800, 600);
        iso.update();
        for (const normal of [new Vector3(0, 1, 0), new Vector3(0.2, 1, -0.1).normalize()]) {
          for (const copy of SHADOW_COPIES) {
            const constant = normal.dot(iso.target) + SHADOW_LIFT + copy.lift;
            expect(shadowPlaneDepth(iso.camera, 1600, 1200, normal, constant, out)).toBe(out);
            for (const [x, z] of [
              [10, 20],
              [12, 18],
              [9, 21],
            ]) {
              const y = (constant - normal.x * x! - normal.z * z!) / normal.y;
              const p = new Vector3(x, y, z).project(iso.camera);
              const sx = (p.x + 1) * 800;
              const sy = (1 - p.y) * 600;
              const depth = coordinateSystem === WebGPUCoordinateSystem ? p.z : (p.z + 1) / 2;
              expect(out.x + out.y * sx + out.z * sy).toBeCloseTo(depth, 12);
              const nearest = Math.floor((depth - out.w) * SHADOW_DEPTH_STEPS) / SHADOW_DEPTH_STEPS;
              for (const [dx, dy] of [
                [-0.125, -0.375],
                [0.375, -0.125],
                [-0.375, 0.125],
                [0.125, 0.375],
              ]) {
                expect(nearest).toBeLessThan(depth + out.y * dx! + out.z * dy!);
              }
            }
          }
        }
      }
    },
  );
});

describe('one draw for a part\'s four penumbra twins (VoxelShadowBatch)', () => {
  it('draws the four twins as its instances, with their own matrices and depth planes, while they leave the camera', () => {
    const nodes = new AtmosphereNodes();
    const scene = new Group();
    const geometry = new BoxGeometry(0.6, 0.3, 0.4);
    const unit = instantiateVoxel([{ role: 'body', turretOffset: 0, geometry }], new MeshStandardNodeMaterial(), nodes);
    unit.root.position.set(10, 0.4, 20);
    unit.root.rotation.y = 0.7;
    scene.add(unit.root);
    setShadowGround(scene, { height: () => 0.4, normal: (_x, _z, out) => out.set(0.2, 1, -0.1).normalize() });
    try {
      scene.updateMatrixWorld(true);
      const batch = unit.root.children.find((o): o is VoxelShadowBatch => o instanceof VoxelShadowBatch)!;
      expect(batch).toBeDefined();
      const twins = batch.twins;
      expect(twins.map((t) => t.copyIndex)).toEqual([1, 2, 3, 4]);
      expect(twins.every((t) => t.visible)).toBe(true);
      expect(batch.visible).toBe(true);
      // The twins are not drawn by the camera while the batch draws for them; copy 0 still is.
      expect(twins.every((t) => t.layers.mask === 0)).toBe(true);
      const core = unit.root.children.find((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh && o.copyIndex === 0)!;
      expect(core.layers.mask).toBe(1 << MIRROR_SKIP_LAYER);
      const g = batch.geometry as InstancedBufferGeometry;
      expect(g.instanceCount).toBe(4);
      twins.forEach((twin, i) => {
        for (let c = 0; c < 4; c++) {
          const a = (g.getAttribute(`shadowMatrix${c}`) as InstancedBufferAttribute).array;
          for (let r = 0; r < 4; r++) expect(a[i * 4 + r]).toBe(Math.fround(twin.matrixWorld.elements[c * 4 + r]!));
        }
      });
      // Depth planes as each twin's own draw computes them.
      const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 400);
      camera.position.set(30, 30, 40);
      camera.lookAt(10, 0, 20);
      camera.updateMatrixWorld();
      const renderer = { getRenderTarget: () => ({ width: 640, height: 480 }), getDrawingBufferSize: (v: Vector2) => v };
      batch.onBeforeRender(renderer as never, scene as never, camera, g, batch.material as never, null as never);
      const planes = (g.getAttribute('shadowPlane') as InstancedBufferAttribute).array;
      twins.forEach((twin, i) => {
        const own = shadowPlaneDepth(camera, 640, 480, twin.planeNormal, twin.planeConstant, new Vector4());
        expect([...planes.slice(i * 4, i * 4 + 4)]).toEqual([own.x, own.y, own.z, own.w].map(Math.fround));
      });
      // The sort position is the first twin's.
      geometry.computeBoundingSphere();
      const centre = twins[0]!.geometry.boundingSphere!.center.clone().applyMatrix4(twins[0]!.matrixWorld);
      expect(g.boundingSphere!.center.distanceTo(centre)).toBeLessThan(1e-12);
      // A hidden twin (another look, review isolation) ends the batch: the twins draw themselves again.
      twins[2]!.visible = false;
      scene.updateMatrixWorld(true);
      expect(batch.visible).toBe(false);
      expect(twins.every((t) => t.layers.mask === 1 << MIRROR_SKIP_LAYER)).toBe(true);
    } finally {
      geometry.dispose();
      nodes.dispose();
    }
  });
});

describe('submerged (translucent) voxel bodies on water', () => {
  it('rest every water twin and the water contact while the body is translucent, and restore them when opaque', () => {
    const nodes = new AtmosphereNodes();
    const geometry = new BufferGeometry();
    const unit = instantiateVoxel([{ role: 'body', turretOffset: 0, geometry }], new MeshStandardNodeMaterial(), nodes);
    const scene = new Group();
    scene.add(unit.root);
    setShadowGround(scene, { height: () => 0.4, waterHeight: () => 0.4 });
    unit.root.position.set(10, 0.4, 20);
    const twins = unit.root.children.filter(
      (o): o is VoxelWaterMesh | VoxelShadowMesh => o instanceof VoxelWaterMesh || o instanceof VoxelShadowMesh,
    );
    scene.updateMatrixWorld(true);
    expect(twins.every((t) => t.visible && t.onWater)).toBe(true);
    unit.root.setOpacity(0.5);
    scene.updateMatrixWorld(true);
    expect(twins.some((t) => t.visible)).toBe(false);
    unit.root.setOpacity(1);
    scene.updateMatrixWorld(true);
    expect(twins.every((t) => t.visible && t.onWater)).toBe(true);
  });

  it('keeps a translucent body on land casting its ground shadow', () => {
    const nodes = new AtmosphereNodes();
    const geometry = new BufferGeometry();
    const unit = instantiateVoxel([{ role: 'body', turretOffset: 0, geometry }], new MeshStandardNodeMaterial(), nodes);
    const scene = new Group();
    scene.add(unit.root);
    setShadowGround(scene, { height: () => 0.4, waterHeight: () => undefined });
    unit.root.position.set(10, 0.4, 20);
    unit.root.setOpacity(0.5);
    scene.updateMatrixWorld(true);
    const shadows = unit.root.children.filter((o): o is VoxelShadowMesh => o instanceof VoxelShadowMesh);
    expect(shadows.some((s) => s.visible)).toBe(true);
  });
});

describe('translucent voxel bodies draw a single layer', () => {
  it('keeps an opaque (surfaced) unit on the opaque path: no depth twin, no translucent variant', () => {
    const nodes = new AtmosphereNodes();
    const unit = instantiateVoxel([{ role: 'body', turretOffset: 0, geometry: new BufferGeometry() }], new MeshStandardNodeMaterial(), nodes);
    const part = unit.root.partMeshes[0]!;
    const opaque = part.material;
    unit.root.setOpacity(1);
    expect(part.children.some((c) => c.name === 'voxel-depth-prepass')).toBe(false);
    expect(part.material).toBe(opaque);
    expect((part.material as MeshStandardNodeMaterial).name).not.toContain(':translucent');
    // submerged, then surfaced again: back to the same opaque material, twin hidden
    unit.root.setOpacity(0.5);
    expect((part.material as MeshStandardNodeMaterial).name).toContain(':translucent');
    unit.root.setOpacity(1);
    expect(part.material).toBe(opaque);
    const twin = part.children.find((c) => c.name === 'voxel-depth-prepass');
    expect(twin?.visible ?? false).toBe(false);
  });

  it('adds a depth-only twin per part while translucent and hides it when opaque again', () => {
    const nodes = new AtmosphereNodes();
    const geometry = new BufferGeometry();
    const unit = instantiateVoxel([{ role: 'body', turretOffset: 0, geometry }], new MeshStandardNodeMaterial(), nodes);
    const part = unit.root.partMeshes[0]!;
    (globalThis as { __hdDepthPrepass?: boolean }).__hdDepthPrepass = true;
    const twinOf = () => part.children.find((c) => c.name === 'voxel-depth-prepass') as Mesh | undefined;
    expect(twinOf()).toBeUndefined();
    unit.root.setOpacity(0.5);
    const twin = twinOf()!;
    expect(twin.visible).toBe(true);
    const depth = twin.material as MeshStandardNodeMaterial;
    expect(depth.colorWrite).toBe(false);
    expect(depth.depthWrite).toBe(true);
    expect(depth.transparent).toBe(true);
    expect(twin.renderOrder).toBeLessThan(part.renderOrder);
    expect((part.material as MeshStandardNodeMaterial).transparent).toBe(true);
    unit.root.setOpacity(1);
    expect(twinOf()!.visible).toBe(false);
    unit.root.setOpacity(0.25);
    expect(twinOf()).toBe(twin);
    expect(twin.visible).toBe(true);
    delete (globalThis as { __hdDepthPrepass?: boolean }).__hdDepthPrepass;
  });

  it('takes its depth-only material back after a host repaint picked it by the shared userData', () => {
    const nodes = new AtmosphereNodes();
    const unit = instantiateVoxel(
      [{ role: 'body', turretOffset: 0, geometry: new BufferGeometry() }],
      new MeshStandardNodeMaterial(),
      nodes,
    );
    const part = unit.root.partMeshes[0]!;
    (globalThis as { __hdDepthPrepass?: boolean }).__hdDepthPrepass = true;
    unit.root.setOpacity(0.5);
    const twin = part.children.find((c) => c.name === 'voxel-depth-prepass') as Mesh;
    const depthOnly = twin.material;
    // What voxelUnits.ts does when a projected page arrives: every mesh with painterDepth data gets the colour material.
    const painted = new MeshStandardNodeMaterial();
    unit.root.traverse((mesh) => {
      if (mesh instanceof Mesh && mesh.userData.painterDepth) mesh.material = painted;
    });
    expect(twin.material).toBe(painted);
    part.renderOrder = 4.002;
    unit.root.updateMatrixWorld(true);
    const after = twin.material as MeshStandardNodeMaterial;
    expect(after.colorWrite).toBe(false);
    expect(after).not.toBe(painted);
    expect(twin.renderOrder).toBeCloseTo(4.001, 6);
    void depthOnly;
    delete (globalThis as { __hdDepthPrepass?: boolean }).__hdDepthPrepass;
  });
});
