import {
  cameraWorldMatrix,
  abs,
  cos,
  float,
  floor,
  fract,
  int,
  ivec2,
  max,
  mix,
  modelWorldMatrix,
  normalWorld,
  pow,
  positionLocal,
  smoothstep,
  sRGBTransferEOTF,
  sRGBTransferOETF,
  sin,
  sign,
  step,
  texture,
  textureLoad,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { meshRelativeYaw, meshSurfaceUntilt } from './voxelArticulation';
import type { ShaderNode } from '../tsl';
import type { VoxelProjectionInputs, VoxelProjectionState } from './voxelProjection';
import { highlightExponent } from './spriteLook';
import { OKLAB_LMS, OKLAB_LAB, OKLAB_INVERSE_LAB, OKLAB_INVERSE_LMS, type Point3 } from './voxelProjectionMath';

/** The matrices match the CPU twin; signed roots also keep out-of-gamut intermediates finite. */
function tonedHouseBase(base: ShaderNode, part: VoxelProjectionInputs): ShaderNode {
  const transform = (matrix: readonly Point3[], v: ShaderNode): ShaderNode =>
    vec3(...matrix.map((row) => v.dot(vec3(...row))));
  const lms = transform(OKLAB_LMS, base).toVar();
  const lab = transform(OKLAB_LAB, sign(lms).mul(pow(abs(lms), 1 / 3))).toVar();
  const lightness = pow(lab.x.max(0), part.toneLightness.z)
    .mul(part.toneLightness.y)
    .add(part.toneLightness.x)
    .clamp()
    .toVar();
  const chroma = lightness.mul(part.toneChroma.y).add(part.toneChroma.x).max(0);
  // Optional hue band (CPU twin houseHueWeight): smoothstep on the cosine of the hue distance, then rotate a/b and scale L.
  const hue = part.toneHue;
  const cosd = lab.y
    .mul(cos(hue.x))
    .add(lab.z.mul(sin(hue.x)))
    .div(lab.yz.length().max(1e-6));
  const edge = cos(hue.y);
  const weight = smoothstep(0, 1, cosd.sub(edge).div(float(1).sub(edge).max(1e-6)).clamp()).toVar();
  const turn = weight.mul(hue.z).toVar();
  const ab = lab.yz.mul(chroma).toVar();
  const rotated = vec2(ab.x.mul(cos(turn)).sub(ab.y.mul(sin(turn))), ab.x.mul(sin(turn)).add(ab.y.mul(cos(turn))));
  const toned = vec3(lightness.mul(weight.mul(hue.w.sub(1)).add(1)).min(1), rotated);
  const inverse = transform(OKLAB_INVERSE_LAB, toned).toVar();
  return transform(OKLAB_INVERSE_LMS, inverse.mul(inverse).mul(inverse)).max(0);
}

/**
 * The look's light gains a projected redraw takes (vpl.ts voxelMeshGains): the voxel units' own (VoxelLightingState,
 * set from HdSettings vehicleSunGain / vehicleSpecularSize by the renderer), so vehicles can be lit apart from
 * terrain, buildings and infantry, and the scene's for a building's voxel turret.
 */
export interface VoxelLookGains {
  /** Sun weight of the Lambert terms (form light, house paint shade, relight ratio); 1 = neutral. */
  sunGain: ShaderNode;
  /** Highlight size: glint exponents divided by its square, intensity multiplied by its square; 1 = neutral. */
  specularSize: ShaderNode;
}

/** Upright source coordinates for a projected twin whose draw matrix has been flattened or mirrored. */
interface ProjectionBasis {
  matrix: ShaderNode;
  position: ShaderNode;
  normal: ShaderNode;
}

/**
 * Exactly four atlas samples, independent of instance count. Positions and yaw follow the complete mesh matrix
 * with the body's surface tilt removed (voxelArticulation.ts meshSurfaceUntilt).
 * `part` is the slot set the drawn object's part is bound to; `house` (a part with house paint or without) is the
 * only thing about a part that changes the shader.
 */
export function projectedVoxelColour(
  part: VoxelProjectionInputs,
  house: boolean,
  state: VoxelProjectionState,
  rawPalette: (index: ShaderNode) => ShaderNode,
  referenceLight: ShaderNode,
  currentLight: ShaderNode,
  gains: VoxelLookGains,
  basis?: ProjectionBasis,
): {
  colour: ShaderNode;
  albedo: ShaderNode;
  emission: ShaderNode;
  coverage: ShaderNode;
  pageCoverage: ShaderNode;
  paint: ShaderNode;
  formLight: ShaderNode;
} {
  // 0 for pages with baked form light: every mesh form term below (and the caller's formAO) scales by it.
  const formLight: ShaderNode = float(1).sub(part.baked.clamp());
  const matrix = basis?.matrix ?? modelWorldMatrix;
  // The body's tilt (ramp, ground) is taken out again: facing and page positions are those of the level body the
  // pages show, so the picture is fixed to the mesh and tilts with it instead of staying level behind it.
  const axis: ShaderNode = meshSurfaceUntilt.mul(matrix.mul(vec4(1, 0, 0, 0)).xyz);
  const theta: ShaderNode = axis.z.negate().atan(axis.x).toVar();
  const facing: ShaderNode = fract(
    float(Math.PI / 2)
      .sub(theta)
      .div(2 * Math.PI),
  ).mul(256);
  const f: ShaderNode = facing.div(part.facingStep);
  const k0: ShaderNode = floor(f);
  const k1: ShaderNode = k0.add(1).mod(part.frameCount);
  const fraction: ShaderNode = fract(f);
  const weight: ShaderNode = mix(step(0.5, fraction), fraction, state.blend.clamp()).toVar();
  const worldOffset: ShaderNode = meshSurfaceUntilt
    .mul(matrix.mul(vec4(basis?.position ?? positionLocal, 0)).xyz)
    .toVar();
  const jx = part.jacobianX,
    jy = part.jacobianY;
  const yaw: ShaderNode = fract(meshRelativeYaw.div(2 * Math.PI)).mul(8);
  const yaw0: ShaderNode = floor(yaw);
  const yaw1: ShaderNode = yaw0.add(1).mod(8);
  const sample = (
    k: ShaderNode,
  ): { colour: ShaderNode; alpha: ShaderNode; paint: ShaderNode; shadow: ShaderNode; emission: ShaderNode } => {
    const delta: ShaderNode = float(Math.PI / 2)
      .sub(k.mul(part.frameAngle))
      .sub(theta);
    const c: ShaderNode = cos(delta),
      s: ShaderNode = sin(delta);
    const d: ShaderNode = vec3(
      c.mul(worldOffset.x).add(s.mul(worldOffset.z)),
      worldOffset.y,
      s.negate().mul(worldOffset.x).add(c.mul(worldOffset.z)),
    );
    const pivot: ShaderNode = textureLoad(part.frameTable, ivec2(int(k), 0)).xy;
    const rect: ShaderNode = textureLoad(part.frameTable, ivec2(int(k), 1));
    const px: ShaderNode = pivot.add(vec2(jx.dot(d), jy.dot(d))).toVar();
    const inside: ShaderNode = step(rect.x, px.x)
      .mul(step(rect.y, px.y))
      .mul(float(1).sub(step(rect.x.add(rect.z), px.x)))
      .mul(float(1).sub(step(rect.y.add(rect.w), px.y)));
    // Top-left atlas convention, upload flipY=false. Clamp to this frame even when coverage is zero.
    const uv: ShaderNode = px.clamp(rect.xy.add(0.5), rect.xy.add(rect.zw).sub(0.5)).div(part.atlasSize);
    const bias: ShaderNode = state.sharpen.clamp(0, 2).negate();
    const colour: ShaderNode = texture(part.colour, uv).bias(bias).toVar();
    const paint: ShaderNode = texture(part.paint, uv).bias(bias).rgb.toVar();
    const emission: ShaderNode = texture(part.emission, uv).bias(bias).r.mul(inside);
    // Pages with headroom store sRGB / exposure (see VoxelProjectionManifest.exposure); 1 leaves the sample as is
    // (a product with 1 is exact), and as a uniform it keeps the shader text the same for every page.
    const shadow: ShaderNode = mix(
      texture(part.shadow, uv).depth(int(yaw0)).bias(bias).r,
      texture(part.shadow, uv).depth(int(yaw1)).bias(bias).r,
      fract(yaw),
    );
    return {
      shadow,
      emission,
      colour: sRGBTransferEOTF(colour.rgb.mul(part.exposure)),
      alpha: colour.a.mul(inside),
      paint,
    };
  };
  const a = sample(k0),
    b = sample(k1);
  const wa: ShaderNode = a.alpha.mul(float(1).sub(weight));
  const wb: ShaderNode = b.alpha.mul(weight);
  const coverage: ShaderNode = wa.add(wb).toVar();
  let colour: ShaderNode = a.colour.mul(wa).add(b.colour.mul(wb)).div(max(coverage, 1e-5));
  // t/ratio are conditional on paint coverage, preventing the unpainted neighbour from diluting a house ramp.
  const ma: ShaderNode = wa.mul(a.paint.r),
    mb: ShaderNode = wb.mul(b.paint.r);
  const paintWeight: ShaderNode = ma.add(mb);
  const mask: ShaderNode = paintWeight.div(max(coverage, 1e-5));
  const n: ShaderNode = basis?.normal ?? normalWorld;
  const highlightGain: ShaderNode = gains.specularSize.mul(gains.specularSize);
  let albedo: ShaderNode = colour;
  if (house) {
    const ramp: ShaderNode = a.paint.gb.mul(ma).add(b.paint.gb.mul(mb)).div(max(paintWeight, 1e-5));
    const index: ShaderNode = ramp.x.mul(15).add(16);
    const lower: ShaderNode = floor(index);
    let house: ShaderNode = mix(rawPalette(lower), rawPalette(lower.add(1).min(31)), fract(index)).mul(ramp.y.mul(2));
    const base = tonedHouseBase(rawPalette(float(16)), part);
    const diffuse = ramp.y.mul(2);
    // A toned base is the paint as displayed at the bake level, like the colour page after its exposure: the same
    // sRGB-scale exposure cancels the later level / levelRef scale (legacy channels fold it into their ratio instead).
    const exposed = (c: ShaderNode): ShaderNode =>
      sRGBTransferEOTF((sRGBTransferOETF(c) as ShaderNode).mul(part.exposure));
    const toned = exposed(base.mul(pow(diffuse, part.toneGamma)).add(vec3(ramp.x)));
    const paintAlbedo = mix(house, exposed(base.mul(diffuse)), part.toneEnabled);
    house = mix(house, toned, part.toneEnabled);
    // Preserve the atlas and remapped paint before all sun/form/glint terms for ambient-only reflections.
    albedo = mix(colour, paintAlbedo, mask);
    // Image models paint the faction colour as nearly flat glossy red (it must stay remappable), so it reads like a
    // sticker next to the shaded redraw. Give it form from the mesh: Lambert against the current sun, normalised to
    // 1 at a typical lit face (n.l = 0.65), plus a Blinn-Phong glint toward the fixed iso camera.
    const lambert: ShaderNode = max(n.dot(currentLight), 0);
    const shade: ShaderNode = lambert
      .mul(0.75)
      .mul(gains.sunGain)
      .add(0.35)
      .div(0.35 + 0.75 * 0.65);
    const view: ShaderNode = cameraWorldMatrix.mul(vec4(0, 0, 1, 0)).xyz.normalize();
    const glint: ShaderNode = pow(
      max(n.dot(currentLight.add(view).normalize()), 0),
      highlightExponent(28, highlightGain),
    )
      .mul(state.paintSpec.max(0))
      .mul(highlightGain);
    house = house.mul(mix(1, shade, state.paintShade.clamp().mul(formLight))).add(glint.mul(formLight));
    colour = mix(colour, house, mask);
  }
  // Form light from the smooth mesh on the whole redraw (house paint already has its own shade above).
  const lit: ShaderNode = max(n.dot(currentLight), 0);
  const form: ShaderNode = lit
    .mul(0.8)
    .mul(gains.sunGain)
    .add(0.3)
    .div(0.3 + 0.8 * 0.65);
  colour = colour.mul(mix(1, form, state.formShade.clamp().mul(float(1).sub(mask)).mul(formLight)));
  const luma: ShaderNode = colour
    .dot(vec3(0.2126, 0.7152, 0.0722))
    .max(1e-4)
    .toVar();
  // Shadows take the full power, highlights about a third of it: the redraws are bright, and a symmetric power
  // pushed light hulls to clipped white; the glint below supplies the bright edges instead.
  const power: ShaderNode = state.contrast
    .sub(1)
    .mul(mix(1, 0.35, step(0.18, luma)))
    .mul(formLight);
  colour = colour.mul(pow(luma.div(0.18), power));
  const eye: ShaderNode = cameraWorldMatrix.mul(vec4(0, 0, 1, 0)).xyz.normalize();
  const sheen: ShaderNode = pow(max(n.dot(currentLight.add(eye).normalize()), 0), highlightExponent(24, highlightGain))
    .mul(smoothstep(0.03, 0.35, luma))
    .mul(step(1e-4, lit))
    .mul(state.spec.max(0).mul(formLight))
    .mul(highlightGain);
  colour = colour.add(vec3(1, 0.97, 0.92).mul(sheen));
  const ratio: ShaderNode = max(n.dot(currentLight), 0)
    .mul(0.4)
    .mul(gains.sunGain)
    .add(0.6)
    .div(max(n.dot(referenceLight), 0).mul(0.4).add(0.6));
  const grey: ShaderNode = colour.dot(vec3(0.2126, 0.7152, 0.0722));
  colour = mix(vec3(grey), colour, state.saturation).max(0).mul(state.gain);
  const albedoLuma: ShaderNode = albedo
    .dot(vec3(0.2126, 0.7152, 0.0722))
    .max(1e-4)
    .toVar();
  const albedoPower: ShaderNode = state.contrast
    .sub(1)
    .mul(mix(1, 0.35, step(0.18, albedoLuma)))
    .mul(formLight);
  albedo = albedo.mul(pow(albedoLuma.div(0.18), albedoPower));
  const albedoGrey: ShaderNode = albedo.dot(vec3(0.2126, 0.7152, 0.0722));
  albedo = mix(vec3(albedoGrey), albedo, state.saturation).max(0).mul(state.gain);
  const shadow: ShaderNode = a.shadow.mul(wa).add(b.shadow.mul(wb)).div(max(coverage, 1e-5));
  const emission: ShaderNode = a.emission
    .mul(wa)
    .add(b.emission.mul(wb))
    .div(max(coverage, 1e-5))
    .mul(part.emissionTint);
  return {
    colour: colour.mul(mix(1, ratio, state.relight.clamp().mul(formLight))).mul(shadow),
    albedo: albedo.mul(shadow),
    emission,
    // A cutout is an opaque page silhouette: surviving filtered edge samples must not bring back old voxel art.
    // Zero is the legacy threshold and retains the original fractional coverage mix exactly.
    coverage: mix(coverage, float(1), part.cutout.sign()).mul(state.strength.clamp()),
    pageCoverage: coverage,
    paint: house ? mask : float(0),
    formLight,
  };
}
