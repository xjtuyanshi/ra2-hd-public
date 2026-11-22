import {
  AddEquation,
  CustomBlending,
  DoubleSide,
  MeshBasicNodeMaterial,
  Object3D,
  OneFactor,
  OneMinusSrcAlphaFactor,
  Vector2,
  Vector3,
  type RenderTarget,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  abs,
  clamp,
  cos,
  dot,
  exp,
  float,
  floor,
  fract,
  fwidth,
  instancedBufferAttribute,
  length,
  max,
  min,
  mix,
  mx_noise_float,
  normalize,
  positionGeometry,
  pow,
  screenUV,
  sin,
  smoothstep,
  sqrt,
  uv,
  vec2,
  vec3,
  vec4,
  uniform,
} from 'three/tsl';
import { viewportBackdrop } from './viewportBackdrop';
import { DirtyAttribute } from './dirtyAttribute';
import { orbOccluderDistances, type OrbOccluder, type OverlayPoint, type OverlayRgb } from './emissiveOverlay';
import { InstancedQuad } from './instancedQuad';
import type { ShaderNode } from './tsl';

export type EnergyOrbConductor = readonly [number, number];

/**
 * Generic data-driven visual specification for a screen-space glass/plasma energy orb with procedural conductor arcs.
 * All spatial offsets (`occluder`, `conductors`) are expressed in orb-radius units (`x` right, `y` down on screen),
 * keeping the shader independent of game rules, filenames, and resolution.
 */
export interface EnergyOrbStyle {
  /** World-space sphere radius (cells). */
  radius: number;
  /** Half-extent of the billboard quad in sphere-radius multiples (must enclose all conductors and halo). */
  quadScale: number;
  /**
   * Camera-nearness tilt along `cameraRight` and `cameraUp` (world units of nearness per world unit of lateral offset),
   * matching the owner sprite's isometric depth ramp so upper orb pixels clear the sprite top while lower pit arcs stay
   * behind foreground vehicles.
   */
  depthTilt?: readonly [number, number];
  /** Deep shadowed glass tint (linear RGB). */
  glassShadow: OverlayRgb;
  /** Sunlit glass tint (linear RGB). */
  glassLit: OverlayRgb;
  /** Share of background scene absorbed/replaced by the cobalt glass medium (0..1). */
  glassOpacity: number;
  /** Screen-space Snell lens refraction strength in sphere-radius fractions. */
  refraction: number;
  /** Saturated inner plasma cloud colour (linear RGB). */
  plasmaMid: OverlayRgb;
  /** Bright inner plasma core colour (linear RGB). */
  plasmaHot: OverlayRgb;
  /** Glass Fresnel rim colour (linear RGB) and gain. */
  rim: OverlayRgb;
  fresnelStrength: number;
  /** Scene-sun glass reflection tint (linear RGB) and gain. */
  specularTint: OverlayRgb;
  specularStrength: number;
  /** Procedural lightning bolt core colour (exposed HDR linear RGB; values > 1 feed bloom) and half-width in engine px. */
  arcCore: OverlayRgb;
  arcWidthPixels: number;
  /** Procedural lightning corona / pit bounce colour (linear RGB) and outer halo gain. */
  arcGlow: OverlayRgb;
  haloStrength: number;
  /** Optional foreground architectural wedge occluder (e.g. a front pylon overlapping part of the globe). */
  occluder?: OrbOccluder;
  /** Up to four conductor anchor points in orb-radius screen coordinates (`x` right, `y` down). */
  conductors: readonly EnergyOrbConductor[];
}

export interface EnergyOrbInstance {
  centre: OverlayPoint;
  style: EnergyOrbStyle;
  /** Camera-ray pull in world units so the orb clears its own recessed sprite card while testing foreground units. */
  push: number;
  /** Stable per-instance hash in [0, 1). */
  seed: number;
  /** Normalized cycle phase in [0, 1), locked to the engine's active animation frame. */
  animPhase: number;
  /** Discrete step index derived from the engine's active animation frame, reseeding bolt paths deterministically. */
  animStep: number;
  /** Normalized discharge surge in [0, 1] keyed to the active animation's frame cycle. */
  surge: number;
  /** Master gain (fade * damage dimming * electrical flicker); <= 0 hides the instance. */
  intensity: number;
}

const INSTANCE_VECTORS = 13;

/** CPU twin of the 3D view-space sphere normal `(nx, ny, nz)` inside the unit disc (`y` down in screen coords). */
export function orbSphereNormal(sx: number, sy: number): readonly [number, number, number] {
  const d2 = sx * sx + sy * sy;
  if (d2 >= 1) {
    const inv = 1 / Math.sqrt(d2);
    return [sx * inv, -sy * inv, 0];
  }
  return [sx, -sy, Math.sqrt(Math.max(0, 1 - d2))];
}

/** CPU twin of the glass Fresnel rim factor on `z = cos(theta_view)`. */
export function orbFresnel(z: number, d: number): number {
  const clampedZ = Math.min(1, Math.max(0, z));
  const rimRamp = Math.min(1, Math.max(0, (d - 0.56) / 0.44));
  const t = rimRamp * rimRamp * (3 - 2 * rimRamp);
  return (1 - clampedZ) ** 3.3 * t;
}

/** CPU twin of the dual-lobe scene-sun specular highlight on the glass sphere. */
export function orbSunSpecular(
  normal: readonly [number, number, number],
  sunView: readonly [number, number, number],
  sunShare = 1,
): { broad: number; sharp: number; caustic: number } {
  const sl = Math.hypot(sunView[0], sunView[1], sunView[2]) || 1;
  const lx = sunView[0] / sl;
  const ly = sunView[1] / sl;
  const lz = sunView[2] / sl;
  const hx = lx;
  const hy = ly;
  const hz = lz + 1;
  const hl = Math.hypot(hx, hy, hz) || 1;
  const ndoth = Math.max(0, (normal[0] * hx + normal[1] * hy + normal[2] * hz) / hl);
  const back = Math.max(0, (-normal[0] * hx - normal[1] * hy + normal[2] * hz) / hl);
  const share = Math.max(0.18, Math.min(1.5, sunShare));
  return {
    broad: ndoth ** 22 * 0.62 * share,
    sharp: ndoth ** 88 * 1.35 * share,
    caustic: back ** 26 * 0.12 * share,
  };
}

/** CPU twin of the Snell convex-sphere UV offset (in sphere-radius screen units, `x` right, `y` down). */
export function orbRefractionShift(sx: number, sy: number, refraction: number): readonly [number, number] {
  const d2 = sx * sx + sy * sy;
  const z = d2 >= 1 ? 0 : Math.sqrt(Math.max(0, 1 - d2));
  const k = (1 - z) * refraction;
  return [-sx * k, -sy * k];
}

/** CPU twin of the foreground architectural wedge test (`true` means hidden behind the building's front pylon). */
export function energyOrbOccluded(sx: number, sy: number, occluder?: OrbOccluder): boolean {
  if (!occluder || !(occluder.to > occluder.from)) return false;
  return orbOccluderDistances(sx, sy, occluder).every((distance) => distance >= 0);
}

/** Deterministic scalar hash in [0, 1) mirrored between CPU tests and TSL bolt seeding. */
export function orbHash01(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function hashNode(x: ShaderNode, y: ShaderNode): ShaderNode {
  return fract(sin(x.mul(127.1).add(y.mul(311.7))).mul(43758.5453123));
}

/** Smooth 1D value noise in [-1, 1] along a lightning path parameter `u`, seeded per engine animation step. */
function boltNoise1D(u: ShaderNode, seed: ShaderNode): ShaderNode {
  const i = floor(u);
  const f = fract(u);
  const w = f.mul(f).mul(float(3).sub(f.mul(2)));
  const a = hashNode(i, seed).mul(2).sub(1);
  const b = hashNode(i.add(1), seed).mul(2).sub(1);
  return mix(a, b, w);
}

/**
 * Evaluate one curved, organically kinked, single-forked procedural lightning arc from `fromPt` to `toPt`
 * in orb-radius screen coordinates (`x` right, `y` down). Pure ALU — zero texture fetches or loops.
 */
function proceduralBoltNode(
  s: ShaderNode,
  fromPt: ShaderNode,
  toPt: ShaderNode,
  seed: ShaderNode,
  radiusPx: ShaderNode,
  widthPx: ShaderNode,
  bowSign: ShaderNode,
  ampScale: ShaderNode,
  flareGain: ShaderNode,
): { core: ShaderNode; glow: ShaderNode } {
  const ab = toPt.sub(fromPt).toVar();
  const lenSq = max(dot(ab, ab), 1e-4).toVar();
  const len = sqrt(lenSq).toVar();
  const dir = ab.div(len).toVar();
  const perp = vec2(dir.y.negate(), dir.x).toVar();
  const rel = s.sub(fromPt).toVar();
  const along = dot(rel, dir).toVar();
  const t = clamp(along.div(len), 0, 1).toVar();
  const lat = dot(rel, perp).toVar();
  const env = sin(t.mul(Math.PI)).toVar();
  const bow = bowSign.mul(0.13);
  const kink = boltNoise1D(t.mul(4.5).add(0.3), seed)
    .mul(0.68)
    .add(boltNoise1D(t.mul(10.2).add(1.7), seed.add(19.3)).mul(0.32))
    .mul(ampScale);
  const jag = bow.add(kink).mul(len).mul(env).toVar();
  const cap = max(max(along.negate(), along.sub(len)), 0);
  const distPx = length(vec2(lat.sub(jag), cap)).mul(radiusPx).toVar();

  // Secondary fork splitting from tFork along UNCLAMPED `along` so no infinite ray can escape either endpoint.
  const hFork = hashNode(seed, float(7.1)).toVar();
  const tFork = float(0.34).add(hFork.mul(0.24)).toVar();
  const forkLen = len.mul(0.38).toVar();
  const forkAlong = along.sub(tFork.mul(len)).toVar();
  const ft = clamp(forkAlong.div(max(forkLen, 1e-4)), 0, 1).toVar();
  const forkSign = hashNode(seed, float(13.7)).greaterThan(0.5).select(float(1), float(-1));
  const envTf = sin(tFork.mul(Math.PI));
  const jagTf = bow
    .add(
      boltNoise1D(tFork.mul(4.5).add(0.3), seed)
        .mul(0.68)
        .add(boltNoise1D(tFork.mul(10.2).add(1.7), seed.add(19.3)).mul(0.32))
        .mul(ampScale),
    )
    .mul(len)
    .mul(envTf);
  const forkLat = jagTf
    .add(forkSign.mul(ft).mul(0.26).mul(len))
    .add(boltNoise1D(ft.mul(5.8).add(0.5), seed.add(41.9)).mul(0.05).mul(len).mul(sin(ft.mul(Math.PI))));
  const forkCap = max(max(forkAlong.negate(), forkAlong.sub(forkLen)), 0);
  const forkDistPx = length(vec2(lat.sub(forkLat), forkCap)).mul(radiusPx).toVar();

  const invW = float(1).div(max(widthPx, 0.2)).toVar();
  const mainRatio = distPx.mul(invW);
  const forkRatio = forkDistPx.mul(invW).mul(1.38);
  const core = exp(mainRatio.mul(mainRatio).negate()).add(
    exp(forkRatio.mul(forkRatio).negate())
      .mul(0.55)
      .mul(float(1).sub(ft.mul(0.65))),
  );
  const glow = exp(distPx.div(max(widthPx.mul(2.1), 0.25)).negate())
    .add(exp(forkDistPx.div(max(widthPx.mul(1.75), 0.25)).negate()).mul(0.32))
    .mul(0.3);
  const flare = exp(length(s.sub(toPt)).mul(-10.5)).mul(flareGain);
  return {
    core: core.add(flare.mul(0.58)),
    glow: glow.add(flare.mul(0.85)),
  };
}

/**
 * Single-batch screen-space glass/plasma energy orb layer (`1` instanced quad draw + `1` shared background copy when
 * visible; `0` draws and `0` copies when empty or disabled).
 */
export class EnergyOrbLayer {
  readonly root = new Object3D();
  readonly mesh: InstancedQuad;
  readonly cameraRight = uniform(new Vector3(1, 0, 0));
  readonly cameraUp = uniform(new Vector3(0, 1, 0));
  readonly toCamera = uniform(new Vector3(0, 0, 1));
  /** Scene sun direction in camera view coordinates `(right, up, toCamera)`. */
  readonly sunView = uniform(new Vector3(-0.48, 0.56, 0.67).normalize());
  readonly sunShare = uniform(1);
  /** Converts exposed linear target radiance into unexposed scene-pass radiance (`1 / mean(exposure)`). */
  readonly hdrScale = uniform(1);
  /** World-unit radius -> `screenUV` scale `(1 / viewWorldWidth, 1 / viewWorldHeight)`. */
  readonly worldToScreenUv = uniform(new Vector2(0.02, 0.03));
  readonly now = uniform(0);

  private readonly data: DirtyAttribute;
  private readonly range = { start: 0, count: 0 };
  private enabled = true;
  private activeCount = 0;
  private readonly renderVisibility: boolean[] = [];

  constructor(
    readonly pixelsPerWorldUnit: number,
    readonly capacity = 64,
  ) {
    this.root.name = 'energy-orbs';
    this.data = new DirtyAttribute(new Float32Array(capacity * INSTANCE_VECTORS * 4), INSTANCE_VECTORS * 4);
    const shared = this.data.interleaved();
    const nodes = Array.from(
      { length: INSTANCE_VECTORS },
      (_, i) => instancedBufferAttribute(shared, 'vec4', INSTANCE_VECTORS * 4, i * 4) as ShaderNode,
    );
    const [
      vCentre, // (x, y, z, radiusWorld)
      vGeom, // (push, quadScale, tiltRight, seed)
      vState, // (animPhase, animStep, surge, intensity)
      vGlassShadow, // (r, g, b, glassOpacity)
      vGlassLit, // (r, g, b, refraction)
      vPlasmaMid, // (r, g, b, fresnelStrength)
      vPlasmaHot, // (r, g, b, specularStrength)
      vRim, // (r, g, b, arcWidthPx)
      vCond23, // (c2x, c2y, c3x, c3y)
      vArcCore, // (r, g, b, tiltUp)
      vArcGlow, // (r, g, b, haloStrength)
      vOccluder, // (cornerX, cornerY, fromRad, toRad)
      vCond01, // (c0x, c0y, c1x, c1y)
    ] = nodes;

    const material = new MeshBasicNodeMaterial();
    material.transparent = true;
    material.depthTest = true;
    material.depthWrite = false;
    material.side = DoubleSide;
    material.blending = CustomBlending;
    material.blendEquation = material.blendEquationAlpha = AddEquation;
    material.blendSrc = material.blendSrcAlpha = OneFactor;
    material.blendDst = material.blendDstAlpha = OneMinusSrcAlphaFactor;
    material.premultipliedAlpha = false;

    const halfSize = vCentre!.w.mul(vGeom!.y);
    const offsetRight = positionGeometry.x.mul(halfSize.mul(2));
    const offsetUp = positionGeometry.y.mul(halfSize.mul(2));
    // Orthographic camera: tilting along `toCamera` matches the building's isometric BUILDNGZ ramp without shifting XY.
    const tiltedPush = vGeom!.x.add(offsetRight.mul(vGeom!.z)).add(offsetUp.mul(vArcCore!.w));
    material.positionNode = vCentre!.xyz
      .add(this.toCamera.mul(tiltedPush))
      .add(this.cameraRight.mul(offsetRight))
      .add(this.cameraUp.mul(offsetUp));

    material.outputNode = Fn(() => {
      // Normalized orb-radius coordinates (`p.y` up, `s.y` down matching screen/engine coordinates).
      const p: ShaderNode = uv().sub(0.5).mul(2).mul(vGeom!.y).toVar();
      const s: ShaderNode = vec2(p.x, p.y.negate()).toVar();
      const d: ShaderNode = length(s).toVar();
      const dfw: ShaderNode = max(fwidth(d), 1e-4).toVar();

      // Architectural foreground wedge occluder (unconditional fwidth in uniform control flow).
      const occDelta = s.sub(vOccluder!.xy).toVar();
      const fromDist = dot(occDelta, vec2(sin(vOccluder!.z).negate(), cos(vOccluder!.z))).toVar();
      const toDist = dot(occDelta, vec2(sin(vOccluder!.w), cos(vOccluder!.w).negate())).toVar();
      const fromFw = max(fwidth(fromDist), 1e-4);
      const toFw = max(fwidth(toDist), 1e-4);
      const occRemoved = smoothstep(fromFw.negate(), float(0), fromDist).mul(
        smoothstep(toFw.negate(), float(0), toDist),
      );
      const orbVisible: ShaderNode = vOccluder!.w
        .greaterThan(vOccluder!.z)
        .select(float(1).sub(occRemoved), float(1))
        .toVar();

      // 3D sphere surface normal & Snell background refraction (unconditional sample in uniform control flow).
      const z: ShaderNode = sqrt(max(float(1).sub(d.mul(d)), 0)).toVar();
      const normal: ShaderNode = vec3(s.x, s.y.negate(), z).toVar();
      const phase = vState!.x;
      const stepIdx = vState!.y;
      const surge = vState!.z;
      const master = vState!.w;
      const seed = vGeom!.w;
      const radiusPx = vCentre!.w.mul(pixelsPerWorldUnit).toVar();

      const swirlTime = phase.mul(Math.PI * 2 * 0.35).add(this.now.mul(0.55));
      const warp = mx_noise_float(vec3(s.mul(2.8), swirlTime.add(seed.mul(13.7))));
      const insideLens = float(1).sub(smoothstep(0.88, 1.04, d));
      const refractLocal = s
        .negate()
        .mul(float(1).sub(z).mul(vGlassLit!.w).add(warp.mul(0.025)))
        .mul(insideLens);
      const refractUv = clamp(
        screenUV.add(vec2(refractLocal.mul(vCentre!.w).mul(this.worldToScreenUv))),
        0.001,
        0.999,
      );
      const bgScene: ShaderNode = viewportBackdrop(refractUv).rgb.max(0).toVar();
      // Normalize background to exposed linear scale so cobalt glass absorption behaves identically day and night.
      const bgExposed = bgScene.div(max(this.hdrScale, 1e-3));
      const bgCompressed = bgExposed.div(float(1).add(bgExposed.mul(4.0)));

      // 1. Deep sapphire-indigo glass medium (darkens chalky painted background while keeping subtle refracted silhouette).
      const sunDir = normalize(this.sunView).toVar();
      const ndotl = clamp(dot(normal, sunDir), 0, 1).toVar();
      const glassTone = mix(vGlassShadow!.rgb, vGlassLit!.rgb, ndotl.mul(0.82));
      const thickBand = float(1).sub(
        exp(
          d
            .sub(0.85)
            .div(0.09)
            .mul(d.sub(0.85).div(0.09))
            .negate(),
        ).mul(0.34),
      );
      const glassBase = bgCompressed
        .mul(0.12)
        .mul(vec3(0.38, 0.62, 1.32))
        .add(glassTone.mul(float(0.38).add(z.mul(0.62))))
        .mul(thickBand);

      // 2. Volumetric 3D spherical-projected animated inner blue-white plasma.
      const projDenom = float(0.4).add(z.mul(0.6));
      const sph = vec2(normal.x.div(projDenom), normal.y.div(projDenom)).mul(2.1).toVar();
      const n1 = mx_noise_float(vec3(sph.add(vec2(swirlTime.mul(0.45), swirlTime.mul(-0.32))), seed.mul(19.1)))
        .mul(0.5)
        .add(0.5)
        .toVar();
      const n2 = mx_noise_float(
        vec3(
          sph
            .mul(2.35)
            .add(vec2(n1.mul(0.95).sub(swirlTime.mul(0.6)), n1.mul(-0.75).add(swirlTime.mul(0.4)))),
          seed.mul(37.3).add(3.1),
        ),
      )
        .mul(0.5)
        .add(0.5);
      const plasmaCloud = pow(clamp(n1.mul(0.55).add(n2.mul(0.45)).sub(0.28).div(0.58), 0, 1), 1.75).toVar();
      const coreMain = exp(
        s.x
          .add(0.17)
          .mul(s.x.add(0.17))
          .add(s.y.add(0.13).mul(s.y.add(0.13)))
          .mul(-3.3),
      );
      const coreLow = exp(
        s.x
          .add(0.08)
          .mul(s.x.add(0.08))
          .add(s.y.sub(0.56).mul(s.y.sub(0.56)))
          .mul(-4.8),
      );
      const plasmaGain = float(0.72).add(surge.mul(0.52));
      const innerPlasma = vPlasmaMid!.rgb
        .mul(plasmaCloud.mul(0.72).mul(z))
        .add(vPlasmaHot!.rgb.mul(coreMain.mul(float(0.42).add(plasmaCloud.mul(0.62)))))
        .add(vPlasmaMid!.rgb.mul(1.35).mul(coreLow.mul(0.38)))
        .mul(plasmaGain);

      // 3. Glass Fresnel rim + live scene-sun soft & crisp specular lobes + opposite internal caustic.
      const fresnel = pow(float(1).sub(z), 3.3).mul(smoothstep(0.56, 1.0, d));
      const rimAsym = float(0.58)
        .add(clamp(s.x.mul(-0.45).add(s.y.mul(-0.25)).add(0.35), 0, 1).mul(0.62))
        .add(clamp(s.y.sub(0.35), 0, 1).mul(0.38));
      const rimRgb = vRim!.rgb.mul(fresnel.mul(rimAsym).mul(vPlasmaMid!.w));

      const halfVec = normalize(sunDir.add(vec3(0, 0, 1))).toVar();
      const ndoth = max(dot(normal, halfVec), 0).toVar();
      const backDot = max(dot(vec3(normal.x.negate(), normal.y.negate(), normal.z), halfVec), 0);
      const sunFactor = max(this.sunShare, 0.18).mul(vPlasmaHot!.w);
      const specBroad = pow(ndoth, 22).mul(0.58).mul(sunFactor);
      const specSharp = pow(ndoth, 88).mul(1.32).mul(sunFactor);
      const caustic = pow(backDot, 26).mul(0.12).mul(sunFactor);
      const specRgb = vRim!.rgb
        .mul(0.65)
        .add(vec3(0.45, 0.52, 0.62))
        .mul(specBroad)
        .add(vec3(1.25, 1.38, 1.72).mul(specSharp))
        .add(vPlasmaMid!.rgb.mul(caustic));

      const sphereExposed = glassBase.add(innerPlasma).add(rimRgb).add(specRgb);
      const sphereCover = float(1).sub(smoothstep(float(1).sub(dfw.mul(1.15)), float(1), d)).mul(orbVisible).mul(
        clamp(master, 0, 1),
      );
      const srcAlpha = sphereCover.mul(vGlassShadow!.w).toVar();
      const spherePremul = sphereExposed.mul(srcAlpha).mul(master.max(0));

      // 4. Engine-frame-keyed procedural lightning: 3 internal plasma tendrils + conductor strikes + cross-cradle web.
      const widthPx = vRim!.w;
      const inSphereMask = float(1).sub(smoothstep(0.89, 0.98, d));
      const internalSeed = stepIdx.add(seed.mul(53.0)).toVar();
      const shimmer = float(0.86).add(sin(this.now.mul(23.0).add(seed.mul(31.0))).mul(0.14));

      let boltCore: ShaderNode = float(0);
      let boltGlow: ShaderNode = float(0);

      // Three internal twisting tendrils anchored near the plasma core and crawling across the inner glass wall.
      for (let i = 0; i < 3; i++) {
        const sSlot = internalSeed.add(i * 11.7);
        const ang = hashNode(sSlot, float(1.3 + i))
          .mul(Math.PI * 1.55)
          .add(0.35 + i * 1.45);
        const rEnd = float(0.66).add(hashNode(sSlot, float(4.9 + i)).mul(0.24));
        const fromIn = vec2(-0.18 + i * 0.04, -0.14 + (i === 1 ? 0.04 : -0.02));
        const toIn = vec2(cos(ang).mul(rEnd), sin(ang).mul(rEnd));
        const b = proceduralBoltNode(
          s,
          fromIn,
          toIn,
          sSlot,
          radiusPx,
          widthPx.mul(0.72),
          float(i % 2 === 0 ? -1 : 1),
          float(0.14),
          float(0),
        );
        const wIn = float(i === 2 ? 0.46 : 0.68).mul(inSphereMask).mul(float(0.65).add(surge.mul(0.45)));
        boltCore = boltCore.add(b.core.mul(wIn));
        boltGlow = boltGlow.add(b.glow.mul(wIn));
      }

      // Four external conductor anchors in vCond01 and vCond23.
      const c0 = vCond01!.xy;
      const c1 = vCond01!.zw;
      const c2 = vCond23!.xy;
      const c3 = vCond23!.zw;
      const hasCond = abs(c0.x).add(abs(c0.y)).greaterThan(1e-4).select(float(1), float(0)).toVar();
      const conds = [c0, c1, c2, c3];

      for (let k = 0; k < 4; k++) {
        const ck = conds[k]!;
        const sBolt = internalSeed.add(k * 23.4 + 101.0);
        const jitter = vec2(hashNode(sBolt, float(2.1)).sub(0.5), hashNode(sBolt, float(5.3)).sub(0.5)).mul(0.08);
        const targetPt = ck.add(jitter).toVar();
        const dirToTarget = normalize(targetPt.add(vec2(1e-4, 1e-4)));
        const rimStart = dirToTarget
          .mul(float(0.84).add(hashNode(sBolt, float(8.7)).mul(0.1)))
          .add(vec2(dirToTarget.y.negate(), dirToTarget.x).mul(hashNode(sBolt, float(11.9)).sub(0.5).mul(0.22)));
        // Gate individual strikes by surge + deterministic frame hash so calm frames crackle softly and peak frames surge.
        const activeGate = smoothstep(0.18, 0.52, hashNode(sBolt, float(15.1)).mul(0.55).add(surge.mul(0.72)));
        const wStrike = hasCond.mul(activeGate).mul(float(0.58).add(surge.mul(0.52)));
        const b = proceduralBoltNode(
          s,
          rimStart,
          targetPt,
          sBolt,
          radiusPx,
          widthPx,
          float(k % 2 === 0 ? -1 : 1),
          float(0.13),
          float(0.44),
        );
        boltCore = boltCore.add(b.core.mul(wStrike));
        boltGlow = boltGlow.add(b.glow.mul(wStrike));
      }

      // Cross-pit conductor arcs (c0 -> c1 and c1 -> c3) creating the horizontal cradle discharge web.
      const crossPairs: readonly [ShaderNode, ShaderNode, number][] = [
        [c0, c1, 1],
        [c1, c3, -1],
      ];
      for (let m = 0; m < crossPairs.length; m++) {
        const [pa, pb, signVal] = crossPairs[m]!;
        const sCross = internalSeed.add(211.0 + m * 31.7);
        const gateCross = smoothstep(0.28, 0.62, hashNode(sCross, float(3.7)).mul(0.45).add(surge.mul(0.75)));
        const wCross = hasCond.mul(gateCross).mul(float(0.52).add(surge.mul(0.48)));
        const b = proceduralBoltNode(
          s,
          pa,
          pb,
          sCross,
          radiusPx,
          widthPx.mul(0.88),
          float(signVal),
          float(0.12),
          float(0.25),
        );
        boltCore = boltCore.add(b.core.mul(wCross));
        boltGlow = boltGlow.add(b.glow.mul(wCross));
      }

      // Soft atmospheric rim halo + restrained cradle-pit bounce light (preserving dark pit machinery contrast).
      const haloGain = vArcGlow!.w;
      const orbHalo = exp(max(d.sub(0.92), 0).mul(-4.0)).mul(0.12).mul(haloGain);
      const pitBounce = exp(
        s.x
          .add(0.34)
          .div(0.76)
          .mul(s.x.add(0.34).div(0.76))
          .add(s.y.sub(1.22).div(0.42).mul(s.y.sub(1.22).div(0.42)))
          .negate(),
      )
        .mul(0.1)
        .mul(hasCond)
        .mul(float(0.5).add(surge.mul(0.6)))
        .mul(haloGain);

      const additiveExposed = vArcCore!.rgb
        .mul(min(boltCore, 1.75).mul(shimmer))
        .add(vArcGlow!.rgb.mul(min(boltGlow, 1.0).mul(shimmer).add(orbHalo).add(pitBounce)))
        .mul(orbVisible)
        .mul(master.max(0));

      // Quad edge safety feather so zero energy ever touches the square quad border.
      const quadEdge = float(1).sub(smoothstep(vGeom!.y.mul(0.88), vGeom!.y, max(abs(s.x), abs(s.y))));
      const totalSceneHdr = spherePremul.add(additiveExposed.mul(quadEdge)).mul(this.hdrScale);
      return vec4(totalSceneHdr, srcAlpha.mul(quadEdge));
    })();

    this.mesh = new InstancedQuad(material, capacity);
    this.mesh.count = 0;
    this.mesh.visible = false;
    // Draw after opaque/alpha world sprites (4), ground units (4.002) and translucent effects, before lamp heads (8).
    this.mesh.renderOrder = 7.5;
    this.root.add(this.mesh);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.syncVisibility();
  }

  get count(): number {
    return this.activeCount;
  }

  private syncVisibility(): void {
    this.mesh.visible = this.enabled && this.activeCount > 0;
  }

  /** Exclude screen-space refraction quads from nested planar water reflection renders (`ReflectorNode`). */
  beginRender(renderer: WebGPURenderer, mainTarget?: RenderTarget | null): void {
    this.renderVisibility.push(this.mesh.visible);
    if (!this.mesh.visible) return;
    const currentTarget = renderer.getRenderTarget();
    if (mainTarget && currentTarget !== mainTarget) {
      this.mesh.visible = false;
    }
  }

  endRender(): void {
    this.mesh.visible = this.renderVisibility.pop() ?? (this.enabled && this.activeCount > 0);
  }

  private write4(index: number, vector: number, x: number, y: number, z: number, w: number): void {
    const offset = vector * 4;
    this.data.setComponent(index, offset, x);
    this.data.setComponent(index, offset + 1, y);
    this.data.setComponent(index, offset + 2, z);
    this.data.setComponent(index, offset + 3, w);
  }

  setOrbs(list: readonly EnergyOrbInstance[]): void {
    let n = 0;
    for (let i = 0; i < list.length && n < this.capacity; i++) {
      const item = list[i]!;
      if (!(item.intensity > 0)) continue;
      const st = item.style;
      const c0 = st.conductors[0] ?? [0, 0];
      const c1 = st.conductors[1] ?? c0;
      const c2 = st.conductors[2] ?? c1;
      const c3 = st.conductors[3] ?? c2;
      const occ = st.occluder;
      const tilt = st.depthTilt ?? [0, 0];
      this.write4(n, 0, item.centre.x, item.centre.y, item.centre.z, st.radius);
      this.write4(n, 1, item.push, st.quadScale, tilt[0], item.seed);
      this.write4(n, 2, item.animPhase, item.animStep, item.surge, item.intensity);
      this.write4(n, 3, st.glassShadow[0], st.glassShadow[1], st.glassShadow[2], st.glassOpacity);
      this.write4(n, 4, st.glassLit[0], st.glassLit[1], st.glassLit[2], st.refraction);
      this.write4(n, 5, st.plasmaMid[0], st.plasmaMid[1], st.plasmaMid[2], st.fresnelStrength);
      this.write4(n, 6, st.plasmaHot[0], st.plasmaHot[1], st.plasmaHot[2], st.specularStrength);
      this.write4(n, 7, st.rim[0], st.rim[1], st.rim[2], st.arcWidthPixels);
      this.write4(n, 8, c2[0], c2[1], c3[0], c3[1]);
      this.write4(n, 9, st.arcCore[0], st.arcCore[1], st.arcCore[2], tilt[1]);
      this.write4(n, 10, st.arcGlow[0], st.arcGlow[1], st.arcGlow[2], st.haloStrength);
      this.write4(
        n,
        11,
        occ?.corner[0] ?? 0,
        occ?.corner[1] ?? 0,
        ((occ?.from ?? 0) * Math.PI) / 180,
        ((occ?.to ?? 0) * Math.PI) / 180,
      );
      this.write4(n, 12, c0[0], c0[1], c1[0], c1[1]);
      n++;
    }
    if (n > 0) {
      if (this.data.updateRanges.length === 0) {
        this.range.start = this.range.count = 0;
        this.data.updateRanges.push(this.range);
      }
      this.data.flush();
    }
    this.activeCount = n;
    this.mesh.count = n;
    this.syncVisibility();
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.root.clear();
    this.root.removeFromParent();
  }
}
