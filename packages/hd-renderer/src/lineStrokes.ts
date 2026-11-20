import { DoubleSide, MeshBasicNodeMaterial, NormalBlending, type Vector3 } from 'three/webgpu';
import {
  Fn,
  cross,
  instancedBufferAttribute,
  length,
  max,
  normalize,
  positionGeometry,
  smoothstep,
  varying,
  vec2,
  vec4,
} from 'three/tsl';
import { DirtyAttribute } from './dirtyAttribute';
import { InstancedQuad } from './instancedQuad';
import type { ShaderNode } from './tsl';

export interface LineStroke {
  from: Vector3;
  to: Vector3;
  /** Linear display RGB; alpha mixes with the scene instead of adding energy to it. */
  color: readonly [number, number, number];
  alpha: number;
}
export const LINE_STROKE_CAPACITY = 4096;

/** Camera-facing, depth-tested, fixed-width strokes. The caller owns coordinate and lifetime policies. */
export class LineStrokes {
  readonly mesh: InstancedQuad;
  private readonly from = new DirtyAttribute(new Float32Array(LINE_STROKE_CAPACITY * 3), 3);
  private readonly to = new DirtyAttribute(new Float32Array(LINE_STROKE_CAPACITY * 3), 3);
  private readonly color = new DirtyAttribute(new Float32Array(LINE_STROKE_CAPACITY * 4), 4);

  constructor(cameraRight: ShaderNode, cameraUp: ShaderNode, width: number, displayScale: ShaderNode) {
    if (!(width > 0) || !Number.isFinite(width)) throw new Error('Line stroke width must be positive');
    const material = new MeshBasicNodeMaterial();
    material.transparent = true;
    material.depthWrite = false;
    material.depthTest = true;
    material.blending = NormalBlending;
    material.side = DoubleSide;
    const a: ShaderNode = instancedBufferAttribute(this.from, 'vec3');
    const b: ShaderNode = instancedBufferAttribute(this.to, 'vec3');
    const tint: ShaderNode = instancedBufferAttribute(this.color, 'vec4');
    const span = length(b.sub(a));
    const spanV = varying(span);
    const quad = varying(positionGeometry.xy);
    material.positionNode = Fn(() => {
      const axis: ShaderNode = span.greaterThan(1e-5).select(b.sub(a).div(span.max(1e-5)), cameraRight);
      const across: ShaderNode = cross(axis, cross(cameraRight, cameraUp));
      const side: ShaderNode = length(across).greaterThan(1e-4).select(normalize(across), cameraRight);
      const along = positionGeometry.x
        .add(0.5)
        .mul(span.add(width))
        .sub(width * 0.5);
      return a.add(axis.mul(along)).add(side.mul(positionGeometry.y.mul(width)));
    })();
    material.colorNode = vec4(tint.xyz.mul(displayScale), 1);
    material.opacityNode = Fn(() => {
      const along = quad.x
        .add(0.5)
        .mul(spanV.add(width))
        .sub(width * 0.5);
      const cap = max(along.negate(), along.sub(spanV))
        .max(0)
        .div(width * 0.5);
      return smoothstep(1, 0, length(vec2(cap, quad.y.mul(2)))).mul(tint.w);
    })();
    this.mesh = new InstancedQuad(material, LINE_STROKE_CAPACITY);
    this.mesh.name = 'line-strokes';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 7;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  set(strokes: readonly LineStroke[]): void {
    const n = Math.min(LINE_STROKE_CAPACITY, strokes.length);
    for (let i = 0; i < n; i++) {
      const s = strokes[i]!;
      this.from.setXYZ(i, s.from.x, s.from.y, s.from.z);
      this.to.setXYZ(i, s.to.x, s.to.y, s.to.z);
      this.color.setXYZW(i, ...s.color, Math.max(0, Math.min(1, s.alpha)));
    }
    this.from.flush();
    this.to.flush();
    this.color.flush();
    this.mesh.count = n;
    this.mesh.visible = n > 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as MeshBasicNodeMaterial).dispose();
  }
}
