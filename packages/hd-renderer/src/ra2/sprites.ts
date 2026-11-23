import { treeToneEligibleNode } from './livingTrees';
import { linearCloudFactor } from '../livingWorldNodes';
import { objectCloudFactor, surfaceCloudFactor, surfaceFollowingCloudFactor } from '../objectCloudTone';
import { cloudToneNode, cloudTreeToneNode } from '../cloudTone';
import type { TerrainDepth } from '../terrainDepth';
import { NOT_CAPTURED_CODE } from '../objectDepth';
import { DirtyAttribute } from '../dirtyAttribute';
import { indexedRectMasks, indexedSourceOf } from '../indexedMasks';
import { InstancedQuad, instancedQuadGeometry } from '../instancedQuad';
import { applyObjectTint } from '../objectTint';
import { instanceSilhouette, setSilhouette } from '../silhouette';
import { bindSlots, bindSlotsBeforeRender, samplingClass, slotMaterial, textureSlot } from '../materialSlots';
import {
  Color,
  InterleavedBufferAttribute,
  LessDepth,
  MeshBasicNodeMaterial,
  NoBlending,
  NormalBlending,
  type Object3D,
  type OrthographicCamera,
  type Texture,
  Vector2,
  Vector3,
  Vector4,
} from 'three/webgpu';
import {
  Fn,
  Discard,
  If,
  cameraFar,
  cameraNear,
  clamp,
  dFdx,
  dFdy,
  exp,
  float,
  floor,
  attribute,
  length,
  log2,
  max,
  min,
  mix,
  positionGeometry,
  positionWorld,
  pow,
  property,
  luminance,
  round,
  screenCoordinate,
  select,
  sin,
  smoothstep,
  step,
  texture,
  uniform,
  varying,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { LightingClass, MapObject, SpriteFrame } from '../../../ra2-assets/src/manifest';
import {
  type AtmosphereNodes,
  DEFAULT_ATMOSPHERE_NODES,
  moonlit,
  LOCAL_LIGHT_HEIGHT_FALLOFF,
  localLightHeadroom,
  objectLightAt,
  pavedAt,
  puddleNoise,
  weatherGroundClearAt,
} from '../atmosphere';
import type { ShaderNode } from '../tsl';
import { sceneLitColour } from '../lighting';
import { bindUnlitSpriteMaterial } from './unlitSprites';
import {
  houseConverterUnlitIndexNode,
  houseConverterUnlitLevelNode,
  unlitShareNode,
  unlitTapWeightNode,
} from './unlitPalette';
import { LEVEL_HEIGHT, PIXELS_PER_CELL_EDGE } from '../world';
import { hdSupersampled, paletteRowOf, type HdAtlas, type Ra2Cache } from './cache';
import { mapLightAt, plainGradeAt, srgbScale } from './mapLighting';
import { ENGINE_SHADOW_OPACITY } from './voxelShadow';
import {
  WIDE_COVERAGE_TAPS,
  hybridCoverageNode,
  hybridSlopeNode,
  isoAlphaNode,
  sharpPhaseNode,
  wideWeightNode,
} from '../pixelArtCoverage';
import { onSpriteAntialias } from '../spriteAntialias';
import { cardDepthNode, SPRITE_DECAL_LIFT, SPRITE_DECAL_LIFT_ROWS } from './cardDepth';
import { NATIVE_UNIT_RENDER_ORDER, type NativeSpriteDepth } from './nativeDepth';
import { GROUND_FRONT_REACH_LEVELS, groundRayHitNode, type GroundRaySearch } from '../groundRay';
import { comparePainterOrder, spritePainterBias, type PainterObject } from './painterOrder';
import {
  GLASS_REFLECTANCE,
  WET_REFLECTION_MAX_OPACITY,
  classRoughness,
  contactShade,
  decodeMaterial,
  followedShadowNode,
  foundationBase,
  glassReflection,
  groundCrystalColour,
  highlightRoughness,
  poweredOcclusion,
  relightFactor,
  sampleMaterial,
  spriteLookFor,
  sunHighlight,
  type SpriteMaterialAtlas,
} from './spriteLook';

export interface SpriteInstance {
  /** World-space anchor: the engine's draw point for this object (canvas centre goes here). */
  anchor: Vector3;
  frame: SpriteFrame;
  /** Palette row key; remappable art uses its house row (see paletteFor). */
  palette: string;
  /** Recover house paint from the indexed source when an HD page has no encoded paint for this art. */
  indexedHousePaint?: boolean;
  /**
   * The engine draws this art through its house's colour-scheme converter (ra2/unlitPalette.ts): building bodies on
   * the unit palette (not TerrainPalette=yes) with their bibs and anims, infantry, SHP vehicles and aircraft. Its
   * original light indices (240-254) then show at their palette colour, untouched by map, scene and look light.
   */
  houseConverter?: boolean;
  /** Explicit tree-class eligibility from the game adapter; no other cards bend. */
  windSway?: boolean;
  /** World units to pull the card towards the camera so terrain around the base never cuts it (see cardPush). */
  push: number;
  shadow: boolean;
  /** Body-card alpha multiplier, default 1. Shadows and ground extras keep their own opacity. */
  opacity?: number;
  /** Infantry's inline SHP footprint stays at the draw point with a solid contact core in every look. */
  infantryShadow?: boolean;
  /**
   * Infantry footprint of art whose HD body page has no contact shadow of its own (ra2/infantryArt.ts): an enhanced
   * look never draws it lighter than its other shadows (infantryFootprintOpacity).
   */
  infantryBare?: boolean;
  /**
   * Terrain objects and map overlays (except high decks) keep the art's own shadow shape, like buildings,
   * with the enhanced look's darkness and softness (spriteLook.ts terrainShadowMatrix).
   */
  terrainShadow?: boolean;
  /** Lay the art on the ground as a decal (ore, smudges, flat overlays) instead of a camera-facing card. */
  flat?: boolean;
  /** Flat decals only: 0..1 ground-crystal relighting, highlights and animated sparkle; absent = unchanged art. */
  glint?: number;
  /**
   * Extra object light on top of the map's (default 1 = none), applied to the palette colour in its own (sRGB) scale
   * and clamped at white, like the engine's palette lighting. For objects (lighting 'ambient') the excess over 1 is
   * ADDED to the map's object level, as the engine does (level + ExtraUnitLight); other classes are multiplied.
   */
  light?: number;
  /**
   * Picture tint of the object this card belongs to (objectTint.ts): the factor on its light level, default 1, and
   * the packed added colour, default 0 (none). Per-instance data; shadows and ground extras never carry one.
   */
  tintLight?: number;
  tintColour?: number;
  /** Caller-selected exemption from the map grade; extra object light and HD received light are unchanged. */
  gradeExempt?: boolean;
  /**
   * How the map's [Lighting] applies (see mapLighting.ts): 'ambient' (default) = level only, for buildings, units,
   * infantry and aircraft; 'full' = level and per-channel colour, for terrain-class art (overlays, smudges, trees);
   * 'none' = no map grade (ore, gems and tiberium trees). `unlit` also bypasses scene/display illumination.
   */
  lighting?: LightingClass;
  /** Display-referred art: preserve its clear-noon HD appearance independently of scene/map light and night grade. */
  unlit?: boolean;
  /** Map-light sample in world X/Z; defaults to the draw anchor. Cell copies can select a texel centre. */
  lightSample?: readonly [number, number];
  /** Optional traversal tie-break and building foundation. Decals/shadows retain physical ground depth. */
  painter?: PainterObject;
  painterPart?: number;
  /**
   * Nearness (world units) added to an upright card without a painter object, to settle depth ties between cards of
   * neighbouring cells: below its base line a card follows the ground under each pixel, so two cards that overlap
   * there have the very same depth and rounding picked the winner row by row (live/overlays.ts overlayTieBias).
   */
  tieBias?: number;
  /** Horizontal high-bridge depth at this height above the draw anchor; leaves screen placement unchanged. */
  deckHeight?: number;
  /** Original-engine body template, horizontal part or bitmap-bottom card; absent preserves analytic depth. */
  nativeDepth?: NativeSpriteDepth;
  /** Test-only native parts such as DoorAnim retain color but never obscure later units through depth writes. */
  depthWrite?: boolean;
  /**
   * Enhanced-look ground decals (see spriteLook.ts), drawn only while their effect is on: 'contact' darkens the ground
   * around `painter.foundation`, 'reflection' mirrors `frame` (an upright card's art) on wet paving below its base.
   */
  kind?: 'contact' | 'reflection';
}

const LIGHTING_CODE: Record<LightingClass, number> = { ambient: 0, full: 1, none: 2 };

/** The map extractor derives overlay 'none' from the rules' Tiberium flag; other ungraded art keeps scene light. */
export function isUnlitMapOverlay(object: Pick<MapObject, 'kind' | 'lighting'>): boolean {
  return object.kind === 'overlay' && object.lighting === 'none';
}

/** World units of depth bias per 15 screen rows of a ground-crystal decal (see placement). */
const CRYSTAL_DECAL_ROW_BIAS = 0.002;

/** flags.x of an instance: 0 card, 1 decal, 2 shadow, 3 contact shade, 4 wet reflection. */
function instanceCode(s: SpriteInstance): number {
  if (s.kind === 'contact') return 3;
  if (s.kind === 'reflection') return 4;
  return s.shadow ? 2 : s.flat ? 1 : 0;
}

/** Draw rank: decals (and contact shades), shadows, wet reflections, then upright cards back to front. */
function instanceRank(s: SpriteInstance): number {
  if (s.kind === 'reflection') return 2;
  return s.flat || s.kind === 'contact' ? 0 : s.shadow ? 1 : 3;
}

/** Draw passes of a sprite layer: the main one, and the enhanced look's ground passes (SpriteLayer.groundPasses). */
type GroundPass = 'main' | 'under' | 'overDepth' | 'over' | 'readOnly' | 'unit' | 'translucent';

/**
 * Largest penumbra radius (1x texels) of the enhanced look's shadow softness. Six texels laid the shadows of thin parts
 * (a crane jib, a chimney) out as faint smears; three keeps a soft golden-hour edge on a still solid shadow.
 * Terrain-object and map-overlay shadows use the narrower terrain cap so art-shaped tree/rock shadows stay readable.
 */
export const SHADOW_PENUMBRA_TEXELS = 3;
/** Largest penumbra radius (1x texels) for shadows marked terrainShadow, including those on clear water. */
export const TERRAIN_SHADOW_PENUMBRA_TEXELS = 1.25;
/**
 * Margin (1x texels) by which the enhanced look widens the quad of a softened SHP shadow on every side. A frame's rect
 * is trimmed to its art, so the art touches all four edges; the filtered coverage reaches 1.5 texels past the art and
 * the penumbra taps SHADOW_PENUMBRA_TEXELS + 1 more, and none of that was drawn outside the rect. Turned with the sun
 * the rect's edges ran across the ground as straight diagonal cuts, sharpest at the far end where the penumbra is
 * widest: tree and palm shadows ending in arrowheads and a rock's shadow left as a cut wedge (live XMP27T8 by day,
 * cinematic look). The margin covers the widest reach; texels outside the rect still read as empty.
 */
export const SHADOW_QUAD_PAD_TEXELS = SHADOW_PENUMBRA_TEXELS + 2;

/**
 * Margin (1x texels) of an instance's quad around its frame rect (CPU twin of the shader's): SHADOW_QUAD_PAD_TEXELS
 * for an SHP shadow other than an infantry footprint while the enhanced look is on, 0 otherwise, so the faithful look
 * and every upright card keep their exact quads.
 */
export function shadowQuadPad(
  s: Pick<SpriteInstance, 'shadow' | 'kind' | 'infantryShadow'>,
  enhanced: boolean,
): number {
  return enhanced && s.shadow && !s.kind && !s.infantryShadow ? SHADOW_QUAD_PAD_TEXELS : 0;
}
/** Penumbra taps (unit radius): eight on two rings, as the shader samples them around the filtered coverage. */
const PENUMBRA_TAPS: readonly (readonly [number, number])[] = Array.from({ length: 8 }, (_, i) => {
  const angle = (i / 8) * Math.PI * 2 + 0.4;
  const r = i % 2 === 0 ? 1 : 0.55;
  return [Math.cos(angle) * r, Math.sin(angle) * r] as const;
});

/**
 * Penumbra radius (1x texels) of a shadow point `offset` (world x/z from the draw point) under softness `softness`: it
 * grows with the distance from the object's base, a building's foundation (`centre`, `half`) or the draw point.
 * Terrain shadows use the narrower cap to preserve the art's shape; other callers retain the full radius.
 */
export function shadowPenumbraRadius(
  offset: readonly [number, number],
  softness: number,
  foundation?: { centre: readonly [number, number]; half: readonly [number, number] },
  terrain = false,
): number {
  const dx = Math.max(0, Math.abs(offset[0] - (foundation?.centre[0] ?? 0)) - (foundation?.half[0] ?? 0));
  const dz = Math.max(0, Math.abs(offset[1] - (foundation?.centre[1] ?? 0)) - (foundation?.half[1] ?? 0));
  const cap = terrain ? TERRAIN_SHADOW_PENUMBRA_TEXELS : SHADOW_PENUMBRA_TEXELS;
  return Math.min(cap, softness * Math.hypot(dx, dz) * 2.2);
}

/**
 * CPU twin of the softened shadow coverage at `texel` (1x atlas texels, texel centres at k + 0.5): the filtered
 * `coverage` there averaged with the eight penumbra taps, each reading the mask `occupied(kx, ky)` (1 or 0)
 * bilinearly, and blended in as the radius grows.
 */
export function shadowPenumbraCoverage(
  occupied: (kx: number, ky: number) => number,
  texel: readonly [number, number],
  coverage: number,
  radius: number,
): number {
  let soft = Math.min(1, Math.max(0, coverage));
  for (const [dx, dy] of PENUMBRA_TAPS) {
    const ax = texel[0] + dx * radius - 0.5;
    const ay = texel[1] + dy * radius - 0.5;
    const kx = Math.floor(ax);
    const ky = Math.floor(ay);
    const fx = ax - kx;
    const fy = ay - ky;
    const top = occupied(kx, ky) * (1 - fx) + occupied(kx + 1, ky) * fx;
    const bottom = occupied(kx, ky + 1) * (1 - fx) + occupied(kx + 1, ky + 1) * fx;
    soft += top * (1 - fy) + bottom * fy;
  }
  const t = Math.min(1, Math.max(0, (radius - 0.3) / 1.2));
  const w = t * t * (3 - 2 * t);
  const c = Math.min(1, Math.max(0, coverage));
  return c + (soft / (PENUMBRA_TAPS.length + 1) - c) * w;
}

/**
 * How far (world units along the view) the enhanced look's 'over' pass pulls SHP shadows and wet reflections in front
 * of their ground plane. Everything stays behind an upright card's base (CARD_CLEARANCE) and ahead of the ground
 * at every sample of 4x MSAA down to 1 engine px per pixel (the farthest sample, 0.375 px from the pixel centre, sees
 * ground 0.0153 nearer); zoomed further out, the nearest samples of a pixel can miss its shadow. Ordinary SHP
 * shadows are pulled by their drawn (softened) coverage in SHADOW_PULL_LEVELS steps (shadowGroundPull); infantry
 * footprints keep five coverage levels and their solid-core pull.
 */
export const GROUND_PULL = { shadow: [0.019, 0.027], infantryCore: 0.028, reflection: 0.0285 } as const;
/**
 * Coverage steps of an ordinary shadow's pull. Shadows in the same step tie exactly, so the first one to draw blocks
 * the others (see SHADOW_EXCLUSIVE_PULL); a continuous pull let two nearly equal dense shadows both pass along the
 * line where their coverages cross (near-black specks in the willow overlap, XMP27T8 sandbox). With 32 steps the
 * drawn shadow is within 1/32 coverage of the densest (about 2% of the ground's brightness at most).
 */
export const SHADOW_PULL_LEVELS = 32;
/**
 * Extra pull of an ordinary shadow's colour fragment over the depth the 'overDepth' pre-pass wrote for it: half a
 * coverage step. The pre-pass leaves the pull of the densest step at each sample; in the 'over' pass only a fragment
 * of that step passes LessDepth, and the first one to draw moves the depth on by the margin, so every later shadow
 * there fails: overlapping shadows darken a pixel once, by the densest one (max, not A over B). Pre-pass and colour
 * pass run the same coverage code; half a step (1.25e-4 of a 400-unit view range) is several depth-buffer steps.
 */
export const SHADOW_EXCLUSIVE_PULL = (GROUND_PULL.shadow[1] - GROUND_PULL.shadow[0]) / SHADOW_PULL_LEVELS / 2;

/**
 * Search of the ground under an SHP shadow's pixel (groundRay.ts, on the terrain's own surface squares, so a cliff top
 * keeps its level up to the rim) in the enhanced look's 'over' pass: from four and a half levels above the object's
 * anchor down to two below it in half-level steps, refined to 1/128 level (well inside the smallest pull). Ramps rise one level per cell, so this covers a tree shadow's reach of three to four cells up or
 * down a slope. Ground further below (under a bridge deck, at the foot of a cliff) keeps the anchor's plane. Overlapping
 * shadows over one pixel are ordered on the ground found here, so they compare by coverage alone.
 */
export const SHADOW_GROUND_SEARCH: GroundRaySearch = { step: LEVEL_HEIGHT / 2, above: 9, below: 4, refine: 6 };
// The flat-ground shortcut (groundRayHitNode's `front`) is only exact while the search stays inside the front box.
if (SHADOW_GROUND_SEARCH.step * SHADOW_GROUND_SEARCH.above > GROUND_FRONT_REACH_LEVELS * LEVEL_HEIGHT)
  throw new Error('SHADOW_GROUND_SEARCH reaches beyond GROUND_FRONT_REACH_LEVELS');

/** Coverage step (0..SHADOW_PULL_LEVELS) of an ordinary shadow's drawn (softened) coverage. */
export function shadowPullRank(coverage: number): number {
  return Math.floor(Math.min(1, Math.max(0, coverage)) * SHADOW_PULL_LEVELS + 0.5);
}

/** CPU twin of the over pass's ordinary-shadow pull: `coverage` is the drawn (softened) one; `drawn`: colour pass. */
export function shadowGroundPull(coverage: number, drawn = false): number {
  const step = (GROUND_PULL.shadow[1] - GROUND_PULL.shadow[0]) / SHADOW_PULL_LEVELS;
  return GROUND_PULL.shadow[0] + shadowPullRank(coverage) * step + (drawn ? SHADOW_EXCLUSIVE_PULL : 0);
}

/**
 * CPU model of one sample of the enhanced look's ordinary SHP shadows, drawn in `order` over the ground, each with its
 * drawn coverage and opacity: the pre-pass keeps the largest pull, then the colour pass draws the first fragment
 * within SHADOW_EXCLUSIVE_PULL of it. Returns the ground's remaining brightness (1 = unshadowed).
 */
export function overPassSample(order: readonly { coverage: number; opacity: number }[], alphaTest = 0.04): number {
  const alpha = (s: { coverage: number; opacity: number }): number => Math.min(1, Math.max(0, s.coverage)) * s.opacity;
  const drawn = order.filter((s) => alpha(s) >= alphaTest);
  let depth = 0;
  for (const s of drawn) depth = Math.min(depth, -shadowGroundPull(s.coverage));
  let light = 1;
  for (const s of drawn) {
    const d = -shadowGroundPull(s.coverage, true);
    if (d < depth) {
      depth = d;
      light *= 1 - alpha(s);
    }
  }
  return light;
}

/**
 * The original infantry blob is solid palette index 12 (black) inside the body frames, not the half-colour shadow
 * blitter used by buildings and voxels: frozen same-frame pairs show the ground under it at 0.00 of the ground beside
 * it, on snow and on temperate ground alike. This is the opacity of that native footprint, and the faithful look's.
 * An enhanced look may draw the footprint as a shadow instead (SpriteLook.infantryShadow, HdSettings.infantryShadow):
 * at twice the resolution the solid blob is a smooth-edged black disc under every soldier, which reads as a hole in
 * bright ground (owner feedback on snow) where the original's few hard pixels read as a contact shadow.
 */
export const INFANTRY_SHADOW_OPACITY = 1;
/**
 * The footprint as a shadow (the cinematic look's HdSettings.infantryShadow): with it the ground under a soldier
 * shows at about half its brightness, like under every other shadow of the engine and under the HD vehicles'
 * contact shadows (0.45 to 0.47 of the ground). This is NOT ENGINE_SHADOW_OPACITY: the HD infantry body pages
 * already carry a soft contact shadow of their own in the footprint's place (alpha 0.25 to 0.5), which the solid
 * footprint used to hide, and the two multiply. Calibrated on same-frame sweeps of this value in frozen live frames
 * (12 conscripts each): 1 -> 0.02 / 0.03 of the ground (snow / temperate), 0.78 -> 0.26 / 0.23, 0.6 -> 0.37 / 0.33,
 * 0.4 -> 0.47 / 0.42, 0.2 -> 0.55 / 0.50, 0 (the body page's shadow alone) -> 0.62 / 0.56.
 */
export const INFANTRY_SHADOW_SOFT_OPACITY = 0.35;
/**
 * Core opacity of an infantry footprint under a look with footprint opacity `look` and shadow darkness `darkness`.
 * The soft footprint opacity counts on the HD body page's own contact shadow; art without one (`bare`, animals) would
 * keep almost no shadow, so it takes at least the look's opacity for every other shadow (the engine's half shadow
 * times the darkness, as buildings and vehicles get). The faithful looks (1) stay solid for all.
 */
export function infantryFootprintOpacity(look: number, bare: boolean, darkness = 1): number {
  return bare ? Math.max(look, Math.min(0.9, darkness * ENGINE_SHADOW_OPACITY)) : look;
}

/**
 * Coverage ramp of infantry contact shadows. The original draws them as solid palette-index-12 blobs inside the body
 * frames; the filtered/upscaled mask is only ~0.5 at the blob's own edge, so a linear ramp left half of every blob
 * lighter than the core. Coverage >= `to` is the full core, while the soft fringe stays at the blob's edge.
 * This affects contact alpha only; the selected native frame and its footprint are unchanged.
 */
export const INFANTRY_SHADOW_RAMP = { from: 0.02, to: 0.22 } as const;

/**
 * CPU twin of the infantry shadow alpha for a filtered mask coverage (0..1). `opacity` is the look's core opacity
 * (SpriteLook.infantryShadow): the native solid footprint by default.
 */
export function infantryShadowAlpha(coverage: number, opacity = INFANTRY_SHADOW_OPACITY): number {
  const t = Math.min(
    1,
    Math.max(0, (coverage - INFANTRY_SHADOW_RAMP.from) / (INFANTRY_SHADOW_RAMP.to - INFANTRY_SHADOW_RAMP.from)),
  );
  return t * t * (3 - 2 * t) * INFANTRY_SHADOW_OPACITY * opacity;
}

/**
 * Shadow opacity cap on clear water: shadowDisplayRatio(0.65) is about 0.62 (the engine's own 0.78 gives 0.5). The
 * earlier cap of 0.12 (about 0.94) removed the shadow of bridges, piers and ships from the water altogether, so a
 * bridge seemed to float; the plane-depth ground pass darkens each pixel once, and in the sandbox the Golden Gate's
 * overlapping deck shadows show no seams at this strength. The lit clear water column keeps it a little lighter than
 * the engine's shadow.
 */
export const CLEAR_WATER_SHADOW_ALPHA = 0.65;

/** 0..1 open water under a ground point while the clear water look is on (per-cell surface class, bilinear). */
function shadowOnClearWater(xz: ShaderNode, nodes: AtmosphereNodes): ShaderNode {
  return texture(nodes.surfaceTexture, xz.div(nodes.surfaceSize)).g.mul(nodes.clearWater);
}

/**
 * Displayed brightness of the ground under a shadow of linear-light opacity `alpha`, relative to the ground beside it,
 * for a display transform of gamma 2.2 (the scene blends in linear light): 0.5 for ENGINE_SHADOW_OPACITY.
 */
export function shadowDisplayRatio(alpha: number): number {
  return Math.pow(Math.max(0, 1 - alpha), 1 / 2.2);
}

/**
 * Filtered coverage of a frame's 1x indexed mask at `texel` (quadratic B-spline over the 3x3 texels around it, texels
 * outside the frame rect empty): the same weights as the sprite colour's coverage.
 */
function frameCoverage(atlas: Texture, atlasSize: ShaderNode, texel: ShaderNode, rect: ShaderNode): ShaderNode {
  const k0: ShaderNode = floor(texel);
  const t0: ShaderNode = texel.sub(k0).sub(0.5);
  const weights = (o: number): ShaderNode =>
    o === 0
      ? float(0.75).sub(t0.mul(t0))
      : o < 0
        ? float(0.5).sub(t0).mul(float(0.5).sub(t0)).mul(0.5)
        : float(0.5).add(t0).mul(float(0.5).add(t0)).mul(0.5);
  const lo: ShaderNode = rect.xy;
  const hi: ShaderNode = rect.xy.add(rect.zw);
  let coverage: ShaderNode = float(0);
  for (const oy of [-1, 0, 1]) {
    for (const ox of [-1, 0, 1]) {
      const k: ShaderNode = k0.add(vec2(ox, oy));
      const inside: ShaderNode = step(lo, k).mul(float(1).sub(step(hi, k)));
      const occupied: ShaderNode = step(0.5, texture(atlas, k.add(0.5).div(atlasSize)).r.mul(255));
      coverage = coverage.add(weights(ox).x.mul(weights(oy).y).mul(occupied).mul(inside.x).mul(inside.y));
    }
  }
  return coverage;
}

const planeSize = new Vector2();
const probe = new Vector3();

/**
 * Coefficients (c0, cx, cy, cY) with which an orthographic camera's normalised depth of the horizontal plane at height
 * Y, seen through the pixel centre (x, y) of a width x height target (pixels, y down), is c0 + cx x + cy y + cY Y.
 */
export function groundPlaneDepth(camera: OrthographicCamera, width: number, height: number, out: Vector4): Vector4 {
  const inverse = camera.projectionMatrixInverse;
  const world = camera.matrixWorld.elements;
  const range = camera.far - camera.near;
  const depthAt = (x: number, y: number, planeY: number): number => {
    // View-space x and y of the pixel (orthographic: independent of the NDC depth used here).
    probe.set((2 * x) / width - 1, 1 - (2 * y) / height, 0.5).applyMatrix4(inverse);
    // World height along the view ray: y_w = m10 x + m11 y + m12 z + m13; solve for the view z on the plane.
    const z = (planeY - world[1]! * probe.x - world[5]! * probe.y - world[13]!) / world[9]!;
    return (-z - camera.near) / range;
  };
  const c0 = depthAt(0, 0, 0);
  return out.set(c0, depthAt(1, 0, 0) - c0, depthAt(0, 1, 0) - c0, depthAt(0, 0, 1) - c0);
}

/** Default SHP shadow blitter; infantry uses solid palette-index-12 contact pixels instead. */
const SHADOW_OPACITY = ENGINE_SHADOW_OPACITY;

/**
 * Placement push for camera-facing geometry (also used by lighting/shadows). Fragment occlusion is reconstructed
 * independently by cardDepth.ts; native bitmap bounds affect that profile, never this placement offset. A pixel d world
 * units below the anchor on screen sees ground d * cot(30°) nearer to the camera than the anchor, so the card must come
 * forward at least that far for its lowest pixel.
 */
export function cardPush(frame: SpriteFrame, scale = 1): number {
  const below = Math.max(0, frame.offset[1] + frame.rect[3] / (scale > 0 ? scale : 1)) / PIXELS_PER_CELL_EDGE;
  return below * Math.sqrt(3) + 0.03;
}

/**
 * hd-spriteaa (spriteAntialias.ts, pixelArtCoverage.ts): one uniform for every sprite graph, so the pilot switches at
 * run time (same frame A/B) without building a shader. 0 keeps the established look exactly.
 */
const spriteAa = uniform(0);
onSpriteAntialias((level) => {
  spriteAa.value = level;
});

/** Explicit-LOD taps of the supersampled HD minification, in pixels from the centre (HD_SUPERSAMPLE_ABOVE_SCALE). */
const HD_SUPERSAMPLE_TAPS: readonly (readonly [number, number])[] = [
  [-0.25, -0.25],
  [0.25, -0.25],
  [-0.25, 0.25],
  [0.25, 0.25],
];

/** What changes a sprite layer's shader (as opposed to the data it draws). */
interface SpriteGraphFeatures {
  /** HD colour page and house-paint mask (else the indexed page through the palette). */
  hd: boolean;
  /** The HD pair is minified with supersampled taps (pages above HD_SUPERSAMPLE_ABOVE_SCALE). */
  hdSupersample: boolean;
  /** The HD page's house-paint saturation; below 1 it adds nodes. */
  paintSaturation: number;
  /** A block-compressed colour page with its grey mask (HdAtlas.greyMask): the grey test reads the mask. */
  greyMask: boolean;
  windows: boolean;
  materials: boolean;
  capture: TerrainDepth | null;
  /**
   * Sampling class of each page (see samplingClass): three writes a texel load or a filtered sample into the shader
   * by the texture's filters, so layers whose pages differ in class cannot share a shader.
   */
  sampling: {
    atlas: SamplingClass;
    hd: SamplingClass;
    remap: SamplingClass;
    greyMask: SamplingClass;
    windows: SamplingClass;
    materials: SamplingClass;
  };
}

type SamplingClass = ReturnType<typeof samplingClass>;

/** The exact grey test of PNG pages: any channel difference marks a texel as not grey-encoded paint. */
export const PNG_GREY_TOLERANCE = 1e-6;

/**
 * Grey test tolerance of a loaded HD pair (HdAtlas.greyTolerance): only a block-compressed colour page has one. Block
 * coding does not keep painted greys exactly grey (a block mixing paint and coloured art is coded in RGB), so the farm
 * records, per compressed page, the tolerance under which its texels take the same grey/non-grey decision as its PNG.
 */
export function hdGreyTolerance(hd: Pick<HdAtlas, 'greyTolerance'>): number {
  return hd.greyTolerance ?? PNG_GREY_TOLERANCE;
}

/**
 * The shader graph of sprite layers: the six pass materials every layer with the same features draws with, and the
 * slots their shader reads a layer's pages from (materialSlots.ts). A layer's materials are clones of these, so three
 * builds each pass's shader once per render pass, not once per layer: a layer for an atlas page a match shows for the
 * first time costs its buffers and bind groups, where it used to cost six shader builds of 70 to 100 ms each (again
 * for the mirror and capture passes) on the thread that presents the frames. Per-instance data comes from the drawn
 * mesh's geometry by attribute name.
 */
class SpriteGraph {
  /** Palette sprites' scene light level; display-referred instances bypass it. */
  readonly light = uniform(new Color(1, 1, 1));
  readonly cameraRight = uniform(new Vector3(1, 0, 0));
  readonly cameraUp = uniform(new Vector3(0, 1, 0));
  readonly toCamera = uniform(new Vector3(0, 1, 0));
  /** Ground-plane depth coefficients of the 'over' pass (see groundPlaneDepth), set per draw. */
  readonly planeCoefficients = uniform(new Vector4());
  /** World direction towards the camera of the 'over' pass's draw (set with planeCoefficients). */
  readonly planeRay = uniform(new Vector3(0, 1, 0));
  /** Slots: the indexed page and its size in texels, the HD pair with its scale to the indexed page, the sidecars. */
  readonly atlasPage: ShaderNode;
  readonly atlasSize = uniform(new Vector2(1, 1));
  readonly hdColour: ShaderNode;
  readonly hdRemap: ShaderNode;
  readonly hdScale = uniform(1);
  /** The bound HD page's grey test tolerance (hdGreyTolerance). */
  readonly hdGreyTolerance = uniform(PNG_GREY_TOLERANCE);
  /** The bound HD page's grey mask (features.greyMask). */
  readonly hdGreyMask: ShaderNode;
  readonly windowsPage: ShaderNode;
  readonly materialPage: ShaderNode;
  /** Per-instance anchor code of capture-enabled layers, for the materials that are captured. */
  captureCode: ShaderNode | null = null;
  readonly materials: Record<
    'main' | 'readOnly' | 'unit' | 'translucent' | 'under' | 'overDepth' | 'over',
    MeshBasicNodeMaterial
  >;

  constructor(cache: Ra2Cache, features: SpriteGraphFeatures) {
    const nodes = cache.nodes ?? DEFAULT_ATMOSPHERE_NODES;
    const { referenceLevel, windowGain } = nodes;
    const look = spriteLookFor(nodes);
    const { capture, sampling } = features;
    this.atlasPage = textureSlot(sampling.atlas);
    this.hdColour = textureSlot(sampling.hd);
    this.hdRemap = textureSlot(sampling.remap);
    this.hdGreyMask = textureSlot(sampling.greyMask);
    this.windowsPage = textureSlot(sampling.windows);
    this.materialPage = textureSlot(sampling.materials);
    // The texture slots stand where the layer's own textures stood: texture() takes a texture node as well.
    const atlasPage = this.atlasPage as unknown as Texture;
    const hdColour = this.hdColour as unknown as Texture;
    const hdRemap = this.hdRemap as unknown as Texture;
    const windowsPage = this.windowsPage as unknown as Texture;
    const materialPage = { texture: this.materialPage as unknown as Texture };

    const atlasSize: ShaderNode = this.atlasSize;
    const paletteRows = float(cache.paletteAtlas.image.height);
    const aAnchor: ShaderNode = attribute('spriteAnchor', 'vec3');
    const aRect: ShaderNode = attribute('spriteRect', 'vec4');
    const aParams: ShaderNode = attribute('spriteParams', 'vec4');
    const aLighting: ShaderNode = attribute('spriteLighting', 'vec3');
    const aLightSample: ShaderNode = aLighting.xy;
    // Constant over an instance: flat, so the untinted value stays exactly (1, 0) in every fragment.
    // (The varying must not share the attribute's name: three then resolves one through the other without end.)
    const aTint: ShaderNode = varying(attribute('spriteTint', 'vec2'), 'spriteTintFlat').setInterpolation(
      'flat',
      'either',
    );
    // Four independent bits share this component; wind adds no vertex buffer or binding.
    const treeWind: ShaderNode = step(7.5, aLighting.z).toVar('spriteTreeWind');
    const converterBits: ShaderNode = aLighting.z.sub(treeWind.mul(8)).toVar('spriteConverterBits');
    const houseConverter: ShaderNode = step(3.5, converterBits).toVar('spriteHouseConverter');
    const lightingBits: ShaderNode = converterBits.sub(houseConverter.mul(4)).toVar('spriteLightingBits');
    const indexedHousePaint: ShaderNode = step(1.5, lightingBits).toVar('spriteIndexedHousePaint');
    const aGradeExempt: ShaderNode = lightingBits.sub(indexedHousePaint.mul(2)).toVar('spriteGradeExempt');
    const aFlags: ShaderNode = attribute('spriteFlags', 'vec4');
    const aOcclusion: ShaderNode = attribute('spriteOcclusion', 'vec4');
    const aNative: ShaderNode = attribute('spriteNative', 'vec4');
    const aNativeOffset: ShaderNode = attribute('spriteNativeOffset', 'vec4');
    const aFlat: ShaderNode = aFlags.x;
    const bodyOpacity: ShaderNode = aNativeOffset.w
      .greaterThanEqual(3)
      .select(aNativeOffset.w.sub(3), 1)
      .toVar('spriteBodyOpacity');
    const isShadow: ShaderNode = step(1.5, aFlat).mul(float(1).sub(step(2.5, aFlat)));
    const isInfantryShadow: ShaderNode = step(1.5, aFlat)
      .mul(float(1).sub(step(2.5, aFlat)))
      .mul(step(0.5, aFlags.w));
    // flags.w of a shadow: 1 or 2 an infantry footprint, -1 a terrain object's shadow (see SpriteInstance.terrainShadow).
    const isTerrainShadow: ShaderNode = step(1.5, aFlat)
      .mul(float(1).sub(step(2.5, aFlat)))
      .mul(step(aFlags.w, -0.5));
    // The map's light for this instance's class, times its own extra light, in the palette's sRGB scale (see
    // mapLighting.ts): 'ambient' takes the level, 'full' the per-channel grade, 'none' nothing.
    const isFull: ShaderNode = step(0.5, aFlags.z).mul(float(1).sub(step(1.5, aFlags.z)));
    const isNone: ShaderNode = step(1.5, aFlags.z);
    const isUnlit: ShaderNode = step(2.5, aFlags.z);
    // Ungraded trees retain their former terrain event policy; self-lit overlays bypass scene lighting altogether.
    const sceneMultiplier: ShaderNode = mix(nodes.sceneObjectMul, nodes.sceneTerrainMul, max(isFull, isNone));
    // Objects ('ambient'): the engine ADDS the extra light to the cell's object level (I + ExtraInfantryLight ...), so
    // at Ambient 0.68 infantry shows at 0.88 of its palette, not 0.68 x 1.2 = 0.82. Terrain-class and unlit instances
    // keep the plain factor (their `light` is 1 in practice).
    const extraLight: ShaderNode = aFlags.y.sub(1);
    const mapLight: ShaderNode = mapLightAt(cache.mapLight, aLightSample);
    // Flat cards (decals, smudges: silhouette class 0, the ground's) take the map's [Lighting] alone like the ground;
    // the light sources' share is applied to the finished picture (HdRenderer mapSourceRatio), never twice.
    const terrainLight: ShaderNode = cache.mapLight
      ? mix(mapLight.rgb, plainGradeAt(cache.mapLight, aLightSample), step(0.5, aFlat))
      : mapLight.rgb;
    const grade: ShaderNode = select(
      aGradeExempt.greaterThan(0.5),
      vec3(aFlags.y),
      mix(mix(vec3(mapLight.a.add(extraLight)), terrainLight.mul(aFlags.y), isFull), vec3(aFlags.y), isNone),
    );
    const objectLit = (c: ShaderNode): ShaderNode => srgbScale(c, grade);
    // What the map's light does to white, in linear light: the look's added light (highlights, glints, mirrored sky)
    // is scaled by it, because the game darkens the whole object, not only its painted colour. Left at full strength
    // on a dark map they made relit buildings brighter than the map (frozen pairs under the cinematic look: the
    // construction yard at 1.46 of the native luminance on MoonPatr and Transylv, object level 0.57-0.60, against
    // 1.17-1.29 on maps at 0.98-1). 1 at an object level of 1 or more.
    const gradeLight: ShaderNode = objectLit(vec3(1)).toVar('spriteGradeLight');
    // Share of this pixel that is a house converter's unlit palette colour (ra2/unlitPalette.ts), set by the colour
    // graph and read by the unlit MRT split; whole self-lit instances (isUnlit) count as 1.
    const unlitShareOut: ShaderNode = property('float', 'spriteUnlitShare');
    const unlitWeight: ShaderNode = max(isUnlit, unlitShareOut);
    // Light of the unlit indices: the engine's untinted multiplier at the object's draw intensity, 1 from 0.236 up.
    // The picture tint's light factor (Iron Curtain and Force Shield pulse, laser designator, deactivated vehicles;
    // see objectTint.ts) is a change of that intensity, so it enters here and never scales these colours directly.
    const unlitLevel: ShaderNode = houseConverterUnlitLevelNode(grade.x.mul(aTint.x)).toVar('spriteUnlitLevel');
    const ppu = float(PIXELS_PER_CELL_EDGE);

    const material = new MeshBasicNodeMaterial();
    material.transparent = true;
    material.blending = NormalBlending;
    // Edges are soft (filtered coverage, see colorNode) and blend; only fully clear fragments are discarded. No
    // alpha-to-coverage: under MSAA it turns the translucent shadows opaque.
    material.alphaTest = 0.04;
    // Margin of the quad around the frame rect (shadowQuadPad): softened SHP shadows under the enhanced look only.
    const quadPad: ShaderNode = step(0.5, look.enabled)
      .mul(step(1.5, aFlat))
      .mul(float(1).sub(step(2.5, aFlat)))
      .mul(float(1).sub(isInfantryShadow))
      .mul(SHADOW_QUAD_PAD_TEXELS)
      .toVar('spriteQuadPad');
    // Quad UV (0..1 across the padded quad) to frame-relative coordinates (0..1 across the rect, beyond it in the pad).
    // Unpadded instances keep the UV itself: the round trip through the rect size is not exact in floating point and
    // moved texel lookups of upright cards at texel boundaries.
    const unpad = (t: ShaderNode, size: ShaderNode): ShaderNode =>
      select(
        quadPad.greaterThan(0),
        t
          .mul(size.add(quadPad.mul(2)))
          .sub(quadPad)
          .div(max(size, 1)),
        t,
      );
    // Raster-relative coordinates from the quad's own UVs (u right, v down). positionLocal cannot be used here: once
    // positionNode is set it refers to the displaced position in the fragment stage.
    const u: ShaderNode = unpad(uv().x, aRect.z);
    const vCard: ShaderNode = unpad(float(1).sub(uv().y), aRect.w);
    const pushAmount: ShaderNode = aParams.w;
    // Enhanced-look instance kinds (codes 3 and 4) and the art's base line under a column (the foundation's front edges
    // for buildings, the draw point's row otherwise), for mirror images on wet ground.
    const isContact: ShaderNode = step(2.5, aFlat).mul(float(1).sub(step(3.5, aFlat)));
    const isReflection: ShaderNode = step(3.5, aFlat);
    // occlusion.zw hold the draw point's offset from the foundation (d = x - z, -x - z), zero for map buildings.
    const baseRow = (px: ShaderNode): ShaderNode =>
      select(
        aOcclusion.x.greaterThan(0),
        foundationBase(px.add(aOcclusion.z.mul(30)), aOcclusion.x, aOcclusion.y).add(aOcclusion.w.mul(15)),
        float(0),
      );
    // Foundation origin and centre on the ground relative to the draw point (world x/z), or the draw point itself.
    const foundationOrigin: ShaderNode = vec2(aOcclusion.w.sub(aOcclusion.z), aOcclusion.z.add(aOcclusion.w)).mul(0.5);
    const hasFoundation: ShaderNode = aOcclusion.x.greaterThan(0);
    const foundationHalf: ShaderNode = select(hasFoundation, aOcclusion.xy.mul(0.5), vec2(0, 0));
    const baseCentre: ShaderNode = select(hasFoundation, foundationOrigin.add(foundationHalf), vec2(0, 0));
    // Sun-following shadow transform (spriteLook.ts followedShadowPoint): turned and stretched about the draw point.
    // Terrain objects and non-high-bridge overlays keep the art's shape (spriteLook.ts setShadowTransforms).
    const followed2d = (offset: ShaderNode): ShaderNode =>
      followedShadowNode(offset, select(isTerrainShadow.greaterThan(0.5), look.terrainShadowMatrix, look.shadowMatrix));
    const softened = (): ShaderNode =>
      isShadow
        .greaterThan(0.5)
        .and(isInfantryShadow.lessThan(0.5))
        .and(look.shadowSoftness.greaterThan(1e-4).or(shadowOnClearWater(positionWorld.xz, nodes).greaterThan(0.01)));
    // Shadows grow a penumbra with distance from their object's base (golden-hour softness): CPU twin
    // shadowPenumbraRadius / shadowPenumbraCoverage. The base is a building's foundation (its walls) or the
    // draw point; measured from the foundation centre, a yard's shadow was blurred to the maximum right at its
    // walls. The filtered coverage is averaged with eight taps on two rings, each tap reading the 1x mask
    // bilinearly: nearest-texel taps laid eight hard copies of the mask over each other, which showed as
    // stair-stepped bands along every edge (live construction yards on XMP27T8). (Turning the rings per pixel
    // traded the bands for visible grain at 1:1.)
    const penumbraCoverage = (texel: ShaderNode, coverage: ShaderNode, px: ShaderNode, py: ShaderNode): ShaderNode => {
      const offset: ShaderNode = vec2(px.div(60).add(py.div(30)), py.div(30).sub(px.div(60)));
      const reach: ShaderNode = length(max(offset.sub(baseCentre).abs().sub(foundationHalf), vec2(0, 0)));
      const cap: ShaderNode = select(
        isTerrainShadow.greaterThan(0.5),
        TERRAIN_SHADOW_PENUMBRA_TEXELS,
        SHADOW_PENUMBRA_TEXELS,
      );
      // Clear water: a shadow on open water has a soft edge of the full penumbra (the light scatters in the
      // water column), so a bridge's shadow is not a hard black frame. Terrain shadows still obey their narrower cap.
      const radius: ShaderNode = max(
        look.shadowSoftness.mul(reach).mul(2.2),
        shadowOnClearWater(positionWorld.xz, nodes).mul(SHADOW_PENUMBRA_TEXELS),
      ).min(cap);
      const lo: ShaderNode = aRect.xy;
      const hi: ShaderNode = aRect.xy.add(aRect.zw);
      const occupiedAt = (k: ShaderNode): ShaderNode => {
        const inside: ShaderNode = step(lo, k).mul(float(1).sub(step(hi, k)));
        const index: ShaderNode = texture(atlasPage, k.add(0.5).div(atlasSize)).r.mul(255);
        return step(0.5, index).mul(inside.x).mul(inside.y);
      };
      const soft: ShaderNode = clamp(coverage, 0, 1).toVar();
      for (const [dx, dy] of PENUMBRA_TAPS) {
        const at: ShaderNode = texel.add(vec2(dx, dy).mul(radius)).sub(0.5);
        const k0: ShaderNode = floor(at);
        const f: ShaderNode = at.sub(k0);
        const top: ShaderNode = mix(occupiedAt(k0), occupiedAt(k0.add(vec2(1, 0))), f.x);
        const bottom: ShaderNode = mix(occupiedAt(k0.add(vec2(0, 1))), occupiedAt(k0.add(vec2(1, 1))), f.x);
        soft.addAssign(mix(top, bottom, f.y));
      }
      const blended: ShaderNode = mix(
        clamp(coverage, 0, 1),
        soft.div(PENUMBRA_TAPS.length + 1),
        smoothstep(0.3, 1.5, radius),
      );
      return blended;
    };
    // A reflection's quad spans the rows from the base line down to the mirror image of the frame's top.
    const reflectionRows = (): ShaderNode => {
      const top: ShaderNode = aParams.y;
      const bottom: ShaderNode = select(
        aOcclusion.x.greaterThan(0),
        aOcclusion.x.add(aOcclusion.y).mul(15).add(aOcclusion.w.mul(15)),
        float(0),
      );
      return vec2(float(0).min(bottom), bottom.mul(2).sub(top));
    };
    // Reflections sample the art at the row mirrored about the base line of their column.
    const reflectedV = (): ShaderNode => {
      const rows: ShaderNode = reflectionRows();
      const px: ShaderNode = aParams.x.add(u.mul(aRect.z));
      const qy: ShaderNode = rows.x.add(vCard.mul(rows.y.sub(rows.x)));
      const base: ShaderNode = baseRow(px);
      // Rain-ruffled water: the mirror row wobbles, more with distance from the base (a blurred, broken image).
      const ripple: ShaderNode = sin(qy.mul(0.7).add(px.mul(0.11)))
        .mul(0.6)
        .add(sin(qy.mul(0.23).sub(px.mul(0.05))).mul(0.9))
        .mul(max(qy.sub(base), 0).mul(0.05).add(0.4));
      const source: ShaderNode = base.mul(2).sub(qy).add(ripple);
      return source.sub(aParams.y).div(max(aRect.w, 1));
    };
    const v: ShaderNode = select(isReflection.greaterThan(0.5), reflectedV(), vCard);
    const cardDepth = (): ShaderNode =>
      cardDepthNode(
        aParams.x.add(u.mul(aRect.z)),
        aParams.y.add(vCard.mul(aRect.w)),
        aOcclusion,
        pushAmount,
        aFlags.w,
        aFlat.greaterThan(0.5),
        { data: aNative, offset: aNativeOffset, template: cache.depthTemplate },
      );
    material.depthNode = cardDepth();
    // Vertex stage: corners from the untouched geometry attribute (+-0.5), widened by the quad's margin.
    const gu: ShaderNode = unpad(positionGeometry.x.add(0.5), aRect.z);
    const gv: ShaderNode = unpad(float(0.5).sub(positionGeometry.y), aRect.w);
    // Enhanced-look ground passes (see SpriteLayer.groundPasses): with the look on, the main pass draws only upright
    // cards; decals and contact shades go to the 'under' pass, SHP shadows and wet reflections to the 'over' pass.
    const enhancedOn: ShaderNode = step(0.5, look.enabled);
    const underKind: ShaderNode = step(0.5, aFlat)
      .mul(float(1).sub(step(1.5, aFlat)))
      .add(isContact);
    const overKind: ShaderNode = step(1.5, aFlat)
      .mul(float(1).sub(step(2.5, aFlat)))
      .add(isReflection);
    const skipIn = (pass: GroundPass): ShaderNode =>
      pass === 'translucent'
        ? aNativeOffset.w.greaterThanEqual(3).select(0, 1)
        : pass === 'readOnly'
          ? aNativeOffset.w.equal(1).select(0, 1)
          : pass === 'unit'
            ? aNativeOffset.w.equal(2).select(0, 1)
            : pass === 'main'
              ? enhancedOn.mul(step(0.5, aFlat)).add(step(0.5, aNativeOffset.w))
              : float(1)
                  .sub(enhancedOn.mul(pass === 'under' ? underKind : overKind))
                  .add(step(0.5, aNativeOffset.w));
    const placement = (pass: GroundPass): ShaderNode =>
      Fn(() => {
        const px = aParams.x.add(gu.mul(aRect.z));
        const py = aParams.y.add(gv.mul(aRect.w));
        const card = aAnchor
          .add(this.cameraRight.mul(px.div(ppu)))
          .sub(this.cameraUp.mul(py.div(ppu)))
          .add(this.toCamera.mul(pushAmount))
          .toVar();
        // Apply only AFTER native placement, with no integer snapping. Camera-plane displacement cannot change
        // anchor/painter depth or the native depth template. The trunk's bottom vertex remains exactly fixed.
        If(nodes.alive.windAmplitude.greaterThan(0), () => {
          If(treeWind.greaterThan(0.5).and(aFlat.lessThan(0.5)), () => {
            const sway = nodes.alive.sway(aAnchor, float(1).sub(gv));
            card.addAssign(this.cameraRight.mul(sway.div(ppu)));
            card.addAssign(this.cameraUp.mul(sway.mul(gu.sub(0.5)).mul(0.08).div(ppu)));
          });
        });
        // Ground decal: invert the engine projection at the anchor's height (1 px right = (1/60, -1/60) cells,
        // 1 px down = (1/30, 1/30) cells), so the art covers exactly the same screen pixels while lying on the ground.
        // Ground-crystal decals (ore cells whose art spills over the cell edge) overlap their neighbours in one plane.
        // Where a pass writes depth, the decal drawn first would reject the overlap of the next one by rounding, which
        // cuts nuggets along straight lines. A depth bias by the pixel's screen row relative to the anchor makes the
        // decal anchored lower on screen (the front cell, drawn later in painter order) win; at most a few thousandths
        // of a cell, well inside SPRITE_DECAL_LIFT.
        const crystalDecal: ShaderNode = step(0.5, aFlat)
          .mul(float(1).sub(step(1.5, aFlat)))
          .mul(step(1e-4, aFlags.w));
        const rowBias: ShaderNode = clamp(py.div(15), -3, 3).mul(-CRYSTAL_DECAL_ROW_BIAS).mul(crystalDecal);
        // The decal plane sits SPRITE_DECAL_LIFT above the ground; the art slides down that plane by the rows the lift
        // would raise it on screen, so its pixels stay exactly where the engine draws them (see SPRITE_DECAL_LIFT_ROWS).
        const lifted = (gx: ShaderNode, gz: ShaderNode): ShaderNode =>
          aAnchor.add(
            vec3(gx.add(SPRITE_DECAL_LIFT_ROWS / 30), SPRITE_DECAL_LIFT, gz.add(SPRITE_DECAL_LIFT_ROWS / 30)),
          );
        const decal = lifted(px.div(60).add(py.div(30)), py.div(30).sub(px.div(60))).add(this.toCamera.mul(rowBias));
        const placed = aFlat.greaterThan(0.5).select(decal, card);
        // Enhanced look (spriteLook.ts). Shadows follow the sun: their ground offsets turn and stretch about the object's
        // draw point (not a building's: see followedShadowPoint); the faithful path keeps the untouched decal.
        const isShadowKind: ShaderNode = step(1.5, aFlat).mul(float(1).sub(step(2.5, aFlat)));
        const turned: ShaderNode = followed2d(vec2(px.div(60).add(py.div(30)), py.div(30).sub(px.div(60))));
        const followed = lifted(turned.x, turned.y);
        // Inline infantry footprints share the body's screen offsets; rotating them would detach them from its feet.
        // A building's shadow (one with a foundation) keeps the art's own shape and place, see followedShadowPoint.
        const follow: ShaderNode = isShadowKind
          .mul(float(1).sub(isInfantryShadow))
          .mul(hasFoundation.select(0, 1))
          .mul(step(1e-4, look.shadowFollow))
          .mul(look.enabled);
        // Contact shades and reflections exist only while their effect is on; otherwise they collapse to a point.
        const rows: ShaderNode = reflectionRows();
        const qy = rows.x.add(gv.mul(rows.y.sub(rows.x)));
        const mirrored = lifted(px.div(60).add(qy.div(30)), qy.div(30).sub(px.div(60)));
        const contactOn: ShaderNode = step(1e-4, look.occlusion).mul(look.enabled);
        const reflectionOn: ShaderNode = step(1e-4, look.reflections.mul(look.wetness)).mul(look.enabled);
        const hidden: ShaderNode = isContact
          .mul(float(1).sub(contactOn))
          .add(isReflection.mul(float(1).sub(reflectionOn)))
          .add(skipIn(pass));
        const enhanced = select(
          isReflection.greaterThan(0.5),
          mirrored,
          select(follow.greaterThan(0.5), followed, placed),
        );
        return select(hidden.greaterThan(0.5), aAnchor, enhanced);
      })();
    material.positionNode = placement('main');
    const footCoverage = nodes.alive
      .coverageAt(mix(positionWorld.xz, aAnchor.xz, nodes.cloudTone.strength.greaterThan(0).select(1, 0)))
      .toVar('aliveCloudCoverage');
    // Eligibility is constant per instance. TIBTRE ore trees are lighting 'none' (extract.ts); converter instances
    // are also excluded so no authored house ramp can enter the foliage grade.
    const treeEligible = treeToneEligibleNode(
      treeWind,
      aFlat,
      aGradeExempt,
      isNone,
      houseConverter,
      indexedHousePaint,
    ).toVar('spriteTreeToneEligible');
    const treeOn: ShaderNode = treeEligible
      .and(nodes.cloudTone.strength.greaterThan(0))
      .and(nodes.cloudTone.treeBlend.greaterThan(0))
      .toVar('spriteTreeToneEnabled');
    // surfaceCloudFactor was already needed by objectCloudFactor. Reuse it; selecting the light share adds no
    // texture reads and the expensive foliage grade below lives in a single instance-uniform If.
    const groundFootShadow = surfaceCloudFactor(nodes, footCoverage).toVar();
    const objectFootShadow = objectCloudFactor(nodes, footCoverage, groundFootShadow).toVar();
    const footShadow = surfaceFollowingCloudFactor(
      objectFootShadow,
      groundFootShadow,
      nodes.cloudTone.treeBlend,
      treeOn,
    ).toVar('aliveCloudFactor');
    const linearFootShadow = linearCloudFactor(footShadow).toVar();
    const shadeSurface = (colour: ShaderNode) => nodes.alive.shadeAt(colour, linearFootShadow);
    // One colour graph per material (the main pass and the enhanced look's ground passes below).
    const colourNode = (): ShaderNode =>
      Fn(() => {
        // Declare once before lit/unlit/relight siblings; a factor first used inside select's lit branch is unsafe.
        footCoverage.toStack();
        treeEligible.toStack();
        treeOn.toStack();
        groundFootShadow.toStack();
        objectFootShadow.toStack();
        footShadow.toStack();
        linearFootShadow.toStack();
        const texel = vec2(aRect.x.add(u.mul(aRect.z)), aRect.y.add(v.mul(aRect.w))).toVar();
        const atlasUv = texel.div(atlasSize);
        const paletteColour = (i: ShaderNode): ShaderNode =>
          texture(cache.paletteAtlas, vec2(i.add(0.5).div(256), aParams.z.add(0.5).div(paletteRows))).rgb;

        // Coverage of the 1x indexed mask, filtered with a quadratic B-spline (the average of four bilinear taps half a
        // texel apart) over the 3x3 texels around this point, texels outside the frame's rect counting as empty. Its
        // edges run as straight lines at any zoom instead of magnified stair steps. `index` is the texel under this
        // point; `fill` the index of the strongest opaque neighbour, used just outside the art (concave corners) so the
        // soft edge never shows palette entry 0. Everything is accumulated in variables and blended arithmetically, so
        // the shared taps are computed once, in order.
        const k0: ShaderNode = floor(texel).toVar();
        const t0: ShaderNode = texel.sub(k0).sub(0.5).toVar();
        const weights = (o: number): ShaderNode =>
          o === 0
            ? float(0.75).sub(t0.mul(t0))
            : o < 0
              ? float(0.5).sub(t0).mul(float(0.5).sub(t0)).mul(0.5)
              : float(0.5).add(t0).mul(float(0.5).add(t0)).mul(0.5);
        const lo: ShaderNode = aRect.xy;
        const hi: ShaderNode = aRect.xy.add(aRect.zw);
        const coverage: ShaderNode = float(0).toVar();
        const index: ShaderNode = float(0).toVar();
        const fill: ShaderNode = float(0).toVar();
        const fillWeight: ShaderNode = float(0).toVar();
        const houseIndex: ShaderNode | null = features.hd ? float(0).toVar() : null;
        const houseWeight: ShaderNode | null = features.hd ? float(0).toVar() : null;
        // Bilinear tents of the opaque taps and of those with an unlit index (unlitPalette.ts unlitShare).
        const unlitTaps: ShaderNode | null = features.hd ? float(0).toVar() : null;
        const opaqueTaps: ShaderNode | null = features.hd ? float(0).toVar() : null;
        // The 3x3 taps' indices and occupancy, reused by the hd-spriteaa edge taps below.
        const innerTaps = new Map<string, { i: ShaderNode; occupied: ShaderNode }>();
        for (const oy of [-1, 0, 1]) {
          for (const ox of [-1, 0, 1]) {
            const k: ShaderNode = k0.add(vec2(ox, oy));
            const inside: ShaderNode = step(lo, k).mul(float(1).sub(step(hi, k)));
            const i: ShaderNode = floor(texture(atlasPage, k.add(0.5).div(atlasSize)).r.mul(255).add(0.5)).toVar();
            const occupied: ShaderNode = step(0.5, i).mul(inside.x).mul(inside.y).toVar();
            innerTaps.set(`${ox},${oy}`, { i, occupied });
            const w: ShaderNode = weights(ox).x.mul(weights(oy).y).mul(occupied).toVar();
            coverage.addAssign(w);
            if (houseIndex && houseWeight) {
              const paintWeight: ShaderNode = w.mul(step(15.5, i)).mul(step(i, 31.5));
              houseIndex.addAssign(i.mul(paintWeight));
              houseWeight.addAssign(paintWeight);
            }
            if (unlitTaps && opaqueTaps) {
              const tent: ShaderNode = unlitTapWeightNode(ox, oy, t0).mul(occupied);
              opaqueTaps.addAssign(tent);
              unlitTaps.addAssign(tent.mul(houseConverterUnlitIndexNode(i)));
            }
            if (ox === 0 && oy === 0) {
              index.assign(i.mul(occupied));
            } else {
              const stronger: ShaderNode = step(fillWeight.add(1e-6), w);
              fill.assign(mix(fill, i, stronger));
              fillWeight.assign(max(fillWeight, w));
            }
          }
        }
        // Shadows take the filtered coverage itself: solid shadow art stays solid with a soft edge, and the stippled
        // shadows of trees and bushes become an even half shadow (their average at 1x) instead of blotches.
        // Existing building/vehicle shadows retain indexed coverage. Only the new infantry page supplies HD alpha.
        const shadowCoverage: ShaderNode = features.hd
          ? mix(clamp(coverage, 0, 1), max(clamp(coverage, 0, 1), texture(hdColour, atlasUv).a), isInfantryShadow)
          : clamp(coverage, 0, 1);
        const infantryAlpha: ShaderNode = smoothstep(INFANTRY_SHADOW_RAMP.from, INFANTRY_SHADOW_RAMP.to, shadowCoverage)
          .mul(INFANTRY_SHADOW_OPACITY)
          .toVar('spriteInfantryShadowAlpha');
        const shadow: ShaderNode = vec4(
          0,
          0,
          0,
          mix(shadowCoverage.mul(SHADOW_OPACITY), infantryAlpha, isInfantryShadow),
        );
        const edge: ShaderNode = smoothstep(0.35, 0.65, coverage);
        // hd-spriteaa (pixelArtCoverage.ts). Screen pixels per indexed texel, from the texel coordinate's own
        // derivatives: here, in uniform control flow, before any per-pixel branch.
        const aaOn: ShaderNode = spriteAa.greaterThan(0.5);
        const pixelsPerTexel: ShaderNode = float(1)
          .div(max(max(length(dFdx(texel)), length(dFdy(texel))), 1e-4))
          .toVar('spriteAaPixelsPerTexel');
        // Under hd-spriteaa these replace, near edges only, the silhouette alpha (`edge`), the house paint, the
        // direction into the art and towards house paint (for the colour of pixels the smoother outline adds), and
        // the luminance the fringe limit compares with (smooth instead of the nearest texel's). Defaults are what the
        // established look uses, so pixels away from edges need no extra taps.
        const aaAlpha: ShaderNode = float(edge).toVar('spriteAaAlpha');
        const aaInward: ShaderNode = vec2(0, 0).toVar('spriteAaInward');
        const houseFrac: ShaderNode | null = features.hd
          ? houseWeight!.div(max(coverage, 1e-4)).toVar('spriteAaHouseFraction')
          : null;
        const aaPaint: ShaderNode | null = houseFrac ? float(houseFrac).toVar('spriteAaPaint') : null;
        // Smooth colour of the art's unpainted original texels around this point (quadratic B-spline weights), and
        // their weight: what shows where the smoother paint edge takes paint away from the HD page.
        const aaUnpainted: ShaderNode | null = features.hd ? vec3(0, 0, 0).toVar('spriteAaUnpainted') : null;
        const aaUnpaintedWeight: ShaderNode | null = features.hd ? float(0).toVar('spriteAaUnpaintedWeight') : null;
        // Away from edges the limit does not apply (solid art): a large default keeps it at 1 without a palette tap.
        const aaLuminance: ShaderNode = float(1e3).toVar('spriteAaLuminance');
        const nearEdge: ShaderNode = coverage.greaterThan(0.001).and(coverage.lessThan(0.999));
        const nearPaint: ShaderNode | null = houseFrac
          ? coverage.greaterThan(0.001).and(houseFrac.greaterThan(0.001)).and(houseFrac.lessThan(0.999))
          : null;
        If(aaOn.and(nearPaint ? nearEdge.or(nearPaint) : nearEdge), () => {
          const wx = WIDE_COVERAGE_TAPS.map((o) => wideWeightNode(float(o).sub(t0.x)).toVar());
          const wy = WIDE_COVERAGE_TAPS.map((o) => wideWeightNode(float(o).sub(t0.y)).toVar());
          const wideSum: ShaderNode = float(0).toVar();
          const toArt: ShaderNode = vec2(0, 0).toVar();
          const houseSum: ShaderNode | null = features.hd ? float(0).toVar() : null;
          const lum: ShaderNode = float(0).toVar();
          WIDE_COVERAGE_TAPS.forEach((oy, y) => {
            WIDE_COVERAGE_TAPS.forEach((ox, x) => {
              let tap = innerTaps.get(`${ox},${oy}`);
              if (!tap) {
                const k: ShaderNode = k0.add(vec2(ox, oy));
                const inside: ShaderNode = step(lo, k).mul(float(1).sub(step(hi, k)));
                const i: ShaderNode = floor(texture(atlasPage, k.add(0.5).div(atlasSize)).r.mul(255).add(0.5)).toVar();
                tap = { i, occupied: step(0.5, i).mul(inside.x).mul(inside.y).toVar() };
              }
              const { i, occupied } = tap;
              const w: ShaderNode = wx[x].mul(wy[y]).mul(occupied).toVar();
              // Texel centre relative to this point: (k0 + o + 0.5) - texel = o - t0.
              const offset: ShaderNode = vec2(ox, oy).sub(t0);
              wideSum.addAssign(w);
              toArt.addAssign(offset.mul(w));
              const painted: ShaderNode = step(15.5, i).mul(step(i, 31.5));
              if (houseSum) houseSum.addAssign(w.mul(painted));
              if (Math.abs(ox) <= 1 && Math.abs(oy) <= 1) {
                const narrow: ShaderNode = weights(ox).x.mul(weights(oy).y).mul(occupied).toVar();
                const tapColour: ShaderNode = paletteColour(i).toVar();
                lum.addAssign(narrow.mul(luminance(tapColour)));
                if (aaUnpainted && aaUnpaintedWeight) {
                  const unpainted: ShaderNode = narrow.mul(float(1).sub(painted));
                  aaUnpainted.addAssign(tapColour.mul(unpainted));
                  aaUnpaintedWeight.addAssign(unpainted);
                }
              }
            });
          });
          const total: ShaderNode = wx
            .reduce((a: ShaderNode, b: ShaderNode) => a.add(b))
            .mul(wy.reduce((a: ShaderNode, b: ShaderNode) => a.add(b)));
          const wide: ShaderNode = wideSum.div(total);
          aaAlpha.assign(
            isoAlphaNode(hybridCoverageNode(coverage, wide), hybridSlopeNode(coverage, wide), pixelsPerTexel),
          );
          aaInward.assign(toArt);
          aaLuminance.assign(lum.div(max(coverage, 1e-4)));
          if (houseFrac && aaPaint && houseSum) {
            // Paint as a share of the art (not of the area): the silhouette does not fade the paint.
            const houseWide: ShaderNode = houseSum.div(max(wideSum, 1e-4));
            aaPaint.assign(
              isoAlphaNode(
                hybridCoverageNode(houseFrac, houseWide),
                hybridSlopeNode(houseFrac, houseWide),
                pixelsPerTexel,
              ),
            );
          }
        });
        // Local light at the ground point under this pixel (decals: the pixel itself; upright art: straight below it on
        // screen, down to the anchor's ground line), fading with the pixel's height above that ground.
        const px = aParams.x.add(u.mul(aRect.z)).toVar();
        const py = aParams.y.add(v.mul(aRect.w)).toVar();
        const flat = aFlat.greaterThan(0.5);
        const down = select(flat, py, max(py, 0));
        const ground = aAnchor.xz.add(vec2(px.div(60).add(down.div(30)), down.div(30).sub(px.div(60)))).toVar();
        const height = select(flat, float(0), max(py.negate(), 0).div(ppu));
        // Upright building art takes ground-only light (a building's own source) inside its own foundation: the
        // pixel's ground projection, clamped a little inside the foundation (objectLightAt).
        const building: ShaderNode = step(0.5, aOcclusion.x).mul(float(1).sub(step(0.5, aFlat)));
        const inset: ShaderNode = min(aOcclusion.xy.mul(0.5), 0.35);
        const projected: ShaderNode = vec2(px.div(60).add(py.div(30)), py.div(30).sub(px.div(60)));
        const own: ShaderNode = aAnchor.xz
          .add(foundationOrigin)
          .add(clamp(projected.sub(foundationOrigin), inset, max(aOcclusion.xy.sub(inset), inset)));
        const local: ShaderNode = objectLightAt(ground, own, building, nodes)
          .div(referenceLevel)
          .mul(exp(height.mul(-LOCAL_LIGHT_HEIGHT_FALLOFF)));
        // The map's light, then the scene light on the night-desaturated colour (house paint keeps its colour) and local
        // lights on the full colour.
        const shade = (c: ShaderNode, paint: ShaderNode): ShaderNode => {
          const lit: ShaderNode = objectLit(c);
          const base = mix(moonlit(lit, nodes), lit, paint).mul(this.light);
          const eventBase = shadeSurface(sceneLitColour(base, sceneMultiplier));
          return select(
            isUnlit.greaterThan(0.5),
            c.mul(look.unlitBaseLight),
            eventBase.add(localLightHeadroom(eventBase, lit.mul(local), nodes.localLightCap)),
          );
        };
        // Lit windows at night: warm amber panes (85 %) or a dimmer cool white (15 %) by the window's variant, each pane
        // with its own brightness; variants above 0.85 stay dark. Kept below the tone mapper's shoulder so panes stay
        // amber instead of washing out to white.
        let glow: ShaderNode = vec3(0, 0, 0);
        if (features.windows) {
          const mask: ShaderNode = texture(windowsPage, atlasUv);
          const variant = mask.g.div(0.85);
          const brightness = float(0.9).add(variant.mul(7.3).fract().mul(0.4));
          const tint = mix(vec3(1.0, 0.64, 0.27), vec3(0.62, 0.68, 0.8), step(0.85, variant));
          const upright = select(flat, float(0), float(1));
          glow = tint.mul(brightness).mul(mask.r).mul(step(mask.g, 0.85)).mul(windowGain).mul(upright);
        }
        let art: ShaderNode;
        let lit: ShaderNode;
        let litAlpha: ShaderNode;
        let litGlow: ShaderNode;
        // House-converter art (upright cards and decals only): its unlit palette colours at their palette value, in
        // the self-lit attachment's clear-noon scale. `unlitShare` is the share of the pixel that is one.
        const houseArt: ShaderNode = houseConverter.mul(float(1).sub(step(1.5, aFlat)));
        let unlitShare: ShaderNode;
        let unlitColour: ShaderNode;
        // The level is 1 for every object light the game uses (it drops only below 0.236), so the display-scale
        // multiply and its sRGB round trip run only for the rare dark object; the branch is uniform over an instance.
        const unlitOf = (c: ShaderNode): ShaderNode => {
          const colour: ShaderNode = vec3(c).toVar('spriteUnlitArt');
          If(unlitLevel.lessThan(1), () => {
            colour.assign(srgbScale(colour, unlitLevel));
          });
          return colour.mul(look.unlitBaseLight);
        };
        if (!features.hd) {
          const shown: ShaderNode = mix(fill, index, step(0.5, index));
          const paint: ShaderNode = step(15.5, shown).mul(step(shown, 31.5));
          // hd-spriteaa: "sharp bilinear" palette colours (pixelArtCoverage.ts sharpPhaseNode) of the opaque texels
          // among the four around this point: flat texel interiors, a one-pixel blend at texel boundaries.
          const sharpColour: ShaderNode = paletteColour(shown).toVar('spriteAaSharpColour');
          const sharpPaint: ShaderNode = float(paint).toVar('spriteAaSharpPaint');
          If(aaOn, () => {
            const base: ShaderNode = floor(texel.sub(0.5)).toVar();
            const phase: ShaderNode = sharpPhaseNode(texel.sub(0.5).sub(base), pixelsPerTexel).toVar();
            const sum: ShaderNode = vec3(0, 0, 0).toVar();
            const weightSum: ShaderNode = float(0).toVar();
            const paintSum: ShaderNode = float(0).toVar();
            for (const dy of [0, 1]) {
              for (const dx of [0, 1]) {
                const k: ShaderNode = base.add(vec2(dx, dy));
                const inside: ShaderNode = step(lo, k).mul(float(1).sub(step(hi, k)));
                const i: ShaderNode = floor(texture(atlasPage, k.add(0.5).div(atlasSize)).r.mul(255).add(0.5)).toVar();
                const w: ShaderNode = (dx ? phase.x : float(1).sub(phase.x))
                  .mul(dy ? phase.y : float(1).sub(phase.y))
                  .mul(step(0.5, i))
                  .mul(inside.x)
                  .mul(inside.y)
                  .toVar();
                sum.addAssign(paletteColour(i).mul(w));
                weightSum.addAssign(w);
                paintSum.addAssign(w.mul(step(15.5, i)).mul(step(i, 31.5)));
              }
            }
            If(weightSum.greaterThan(1e-4), () => {
              sharpColour.assign(sum.div(weightSum));
              sharpPaint.assign(paintSum.div(weightSum));
            });
          });
          // The native page shows each original texel's own colour, so the share is that texel's.
          unlitShare = houseArt.mul(houseConverterUnlitIndexNode(shown)).toVar('spriteUnlitShareHere');
          unlitColour = unlitOf(paletteColour(shown)).toVar('spriteUnlitColour');
          lit = shade(sharpColour, sharpPaint).toVar();
          litGlow = glow.mul(aaAlpha).toVar();
          litAlpha = aaAlpha.toVar();
          art = vec4(lit.add(litGlow), litAlpha);
        } else {
          let hdArt: ShaderNode;
          let hdPaint: ShaderNode;
          // Non-grey texels of the PNG, sampled exactly like the colour (see HdAtlas.greyMask).
          let hdNonGrey: ShaderNode | null = null;
          if (!features.hdSupersample) {
            hdArt = texture(hdColour, atlasUv);
            hdPaint = texture(hdRemap, atlasUv).r;
            if (features.greyMask) hdNonGrey = texture(this.hdGreyMask, atlasUv).r;
          } else {
            // See HD_SUPERSAMPLE_ABOVE_SCALE. The footprint is measured in HD texels; colour is averaged weighted by
            // alpha (the pages hold straight alpha, so a transparent tap must not pull its bled colour in).
            const dx: ShaderNode = dFdx(atlasUv).toVar();
            const dy: ShaderNode = dFdy(atlasUv).toVar();
            const hdSize: ShaderNode = atlasSize.mul(this.hdScale);
            const footprint: ShaderNode = max(length(dx.mul(hdSize)), length(dy.mul(hdSize)));
            const lod: ShaderNode = max(log2(max(footprint, 1e-6)).sub(1), 0).toVar();
            const rgb: ShaderNode = vec3(0).toVar();
            const alpha: ShaderNode = float(0).toVar();
            const paintSum: ShaderNode = float(0).toVar();
            const nonGreySum: ShaderNode | null = features.greyMask ? float(0).toVar() : null;
            for (const [sx, sy] of HD_SUPERSAMPLE_TAPS) {
              const at: ShaderNode = atlasUv.add(dx.mul(sx)).add(dy.mul(sy));
              const tap: ShaderNode = texture(hdColour, at).level(lod).toVar();
              rgb.addAssign(tap.rgb.mul(tap.a));
              alpha.addAssign(tap.a);
              paintSum.addAssign(texture(hdRemap, at).level(lod).r);
              // Weighted like the colour: the alpha-weighted average is non-grey when a tap that counts is.
              nonGreySum?.addAssign(texture(this.hdGreyMask, at).level(lod).r.mul(tap.a));
            }
            const taps = HD_SUPERSAMPLE_TAPS.length;
            hdArt = vec4(rgb.div(max(alpha, 1e-5)), alpha.div(taps));
            hdPaint = paintSum.div(taps);
            hdNonGrey = nonGreySum;
          }
          const sourcePaint: ShaderNode = indexedHousePaint.mul(step(15.5, index)).mul(step(index, 31.5));
          const paint: ShaderNode = max(hdPaint, sourcePaint).toVar('spritePaint');
          // House paint was written as grey(i) = 255 - (i - 16) * 15 in sRGB; invert it to a fractional remap index and
          // take the instance's house colours from its palette row, blending between neighbouring entries.
          const grey = pow(hdArt.g.max(0), 1 / 2.2).mul(255);
          const encodedIndex = clamp(float(16).add(float(255).sub(grey).div(15)), 16, 31);
          // Buildings are remapped by the engine even when their art says Remapable=no. Some installed pages have
          // encoded grey paint for these sprites (keep its redraw shading); older pages have an empty mask or bake
          // the palette's red into a non-grey masked texel. Reuse the indexed taps for the owner's original ramp in
          // those places, retaining the HD colour/detail everywhere else. The weighted ramp also covers mask fringes.
          // A block-compressed colour page does not keep exact greys: its grey mask carries the PNG's own decision.
          const nonGrey: ShaderNode = hdNonGrey
            ? step(1e-6, hdNonGrey)
            : step(this.hdGreyTolerance, max(hdArt.r.sub(hdArt.g).abs(), hdArt.g.sub(hdArt.b).abs()));
          const indexedFallback: ShaderNode = max(
            sourcePaint.mul(float(1).sub(step(1e-6, hdPaint))),
            indexedHousePaint.mul(step(1e-6, hdPaint)).mul(nonGrey),
          );
          const originalIndex: ShaderNode = clamp(
            select(houseWeight!.greaterThan(1e-6), houseIndex!.div(max(houseWeight!, 1e-6)), index),
            16,
            31,
          );
          const remapIndex: ShaderNode = mix(encodedIndex, originalIndex, indexedFallback).toVar('spriteRemapIndex');
          // hd-spriteaa on 2x pages (4x pages keep their own redrawn alpha and paint): the paint edge is the house
          // texels' smooth iso-line (aaPaint) instead of the 2x-nearest remap page, and within a texel of that edge
          // the shade comes from the original indices' smooth average (originalIndex), not from the HD page's encoded
          // grey, which there is mixed with the neighbouring colours (the white dots and seams of the paint edge).
          // `baseColour` is the art under the paint: inside the outline the HD colour; where the smoother outline
          // adds pixels the HD page has no art (or only the encoded grey of paint the outline took away), so the
          // HD colour a texel further into the art (or away from the paint) stands in.
          const baseColour: ShaderNode = vec3(hdArt.rgb).toVar('spriteAaBaseColour');
          if (!features.hdSupersample) {
            If(aaOn, () => {
              // Art whose paint the engine remaps: the remap page's mip 2 (2x2 original texels) has paint nearby.
              const remappable: ShaderNode = max(
                step(0.01, texture(hdRemap, atlasUv).level(float(2)).r),
                indexedHousePaint,
              );
              If(remappable.greaterThan(0.5), () => {
                paint.assign(aaPaint!);
                remapIndex.assign(
                  mix(originalIndex, encodedIndex, smoothstep(0.9, 1.0, hdPaint).mul(float(1).sub(indexedFallback))),
                );
                // Paint the smoother edge took away: the HD page there holds only the encoded grey, so the smooth
                // colour of the neighbouring unpainted original texels stands in (a sliver under half a texel wide).
                If(hdPaint.greaterThan(aaPaint!.add(0.02)).and(aaUnpaintedWeight!.greaterThan(1e-3)), () => {
                  baseColour.assign(aaUnpainted!.div(aaUnpaintedWeight!));
                });
              });
              If(hdArt.a.lessThan(0.99).and(aaAlpha.greaterThan(0)), () => {
                const into: ShaderNode = aaInward.div(max(length(aaInward), 1e-5)).div(atlasSize);
                const near: ShaderNode = texture(hdColour, atlasUv.add(into.mul(0.75))).level(float(0));
                const far: ShaderNode = texture(hdColour, atlasUv.add(into.mul(1.5))).level(float(0));
                const inner: ShaderNode = mix(far.rgb, near.rgb, step(0.5, near.a));
                baseColour.assign(mix(inner, hdArt.rgb, hdArt.a));
              });
            });
          }
          const i0 = floor(remapIndex);
          let house: ShaderNode = mix(paletteColour(i0), paletteColour(i0.add(1).min(31)), remapIndex.sub(i0));
          if (features.paintSaturation < 1) {
            // Palette samples are linear; preserve Rec.709 luminance and the encoded shading. Default pages add no nodes.
            const greyHouse = house.dot(vec3(0.2126, 0.7152, 0.0722));
            house = mix(vec3(greyHouse), house, features.paintSaturation);
          }
          const colour = mix(baseColour, house, paint);
          // The upscaler saw the art over a flat background, so HD texels next to transparent ones carry a light fringe
          // of it (pale rings around the holes in foliage). Within about one original texel of any transparent texel the
          // HD colour keeps its own hue but is never brighter than the original's texel there (the palette colour of the
          // nearest opaque texel): the pale fringe goes, without a rim of raw palette colours (bright green dots,
          // salmon outlines) around the silhouette.
          const nearest: ShaderNode = paletteColour(mix(fill, index, step(0.5, index)));
          const solid: ShaderNode = smoothstep(0.8, 1.0, coverage);
          // Under hd-spriteaa the comparison is with the smooth luminance of the original texels around (aaLuminance):
          // the nearest texel's put a 1x step into every edge's brightness.
          const limit: ShaderNode = select(aaOn.and(nearEdge), aaLuminance, luminance(nearest))
            .div(max(luminance(colour), 1e-4))
            .min(1);
          const fringed: ShaderNode = mix(colour.mul(limit), colour, solid).toVar('spriteFringedColour');
          unlitShare = houseArt.mul(unlitShareNode(unlitTaps!, opaqueTaps!)).toVar('spriteUnlitShareHere');
          unlitColour = unlitOf(fringed).toVar('spriteUnlitColour');
          lit = shade(fringed, paint).toVar();
          litGlow = vec3(glow).toVar();
          // hd-spriteaa: on 2x pages the HD alpha is the original mask doubled (its steps), so the smooth outline
          // alone is the alpha; 4x pages carry redrawn alpha and keep it.
          litAlpha = (features.hdSupersample ? hdArt.a.mul(edge) : select(aaOn, aaAlpha, hdArt.a.mul(edge))).toVar();
          art = vec4(lit.add(litGlow), litAlpha);
        }
        const result: ShaderNode = mix(art, shadow, isShadow).toVar();
        // Enhanced look (spriteLook.ts): skipped entirely in the faithful default, so its colours stay untouched.
        If(look.enabled.greaterThan(0.5), () => {
          const flatArt: ShaderNode = aFlat.greaterThan(0.5);
          const view: ShaderNode = this.toCamera;
          const sun: ShaderNode = look.sunDirection;
          const wet: ShaderNode = look.wetness;
          // Upright art with material data: relight as a delta on the baked shading, occlusion, highlights, glass.
          if (features.materials) {
            // hd-spriteaa: the material page holds original-resolution normals; their quadratic B-spline (four
            // bilinear taps half a texel apart) keeps relighting from stepping at every original texel.
            const materialTexel: ShaderNode = texture(materialPage.texture, atlasUv).toVar('spriteMaterialTexel');
            If(spriteAa.greaterThan(1.5), () => {
              const half: ShaderNode = float(0.5).div(atlasSize);
              materialTexel.assign(
                texture(materialPage.texture, atlasUv.add(vec2(half.x, half.y)))
                  .add(texture(materialPage.texture, atlasUv.add(vec2(half.x.negate(), half.y))))
                  .add(texture(materialPage.texture, atlasUv.add(vec2(half.x, half.y.negate()))))
                  .add(texture(materialPage.texture, atlasUv.sub(half)))
                  .mul(0.25),
              );
            });
            const m = decodeMaterial(materialTexel);
            const weight: ShaderNode = m.has.mul(float(1).sub(step(0.5, aFlat)));
            const factor: ShaderNode = mix(vec3(1), relightFactor(m.normal, look), look.relight.mul(weight));
            const occlusion: ShaderNode = mix(
              float(1),
              poweredOcclusion(m.ao, look.aoPower),
              look.occlusion.mul(weight),
            );
            const base: ShaderNode = lit.mul(factor).mul(occlusion);
            const glass: ShaderNode = smoothstep(0.75, 0.98, m.spec).mul(weight);
            // Glass: a street-level mirror (see glassReflection) with sky, cloud streaks and a sun glint, tinted by the
            // pane. Its own strength (look.glass) is independent of the facade highlights (look.specular).
            const facade: ShaderNode = vec2(ground.x.add(ground.y), py.div(ppu).negate());
            const pane = glassReflection(m.normal, view, sun, facade, lit, look);
            const reflectance: ShaderNode = look.glass
              .mul(glass.mul(GLASS_REFLECTANCE))
              .add(look.specular.mul(wet.mul(weight).mul(0.05)));
            const roughness: ShaderNode = highlightRoughness(classRoughness(m.spec, wet), look.specularSize);
            // Facades and roofs: a physical GGX highlight, weak on matte classes.
            const highlight: ShaderNode = sunHighlight(m.normal, sun, view, roughness, float(0.03))
              .mul(look.sunLight)
              .mul(gradeLight)
              .mul(look.specularSize.mul(look.specularSize))
              .mul(
                look.specular
                  .mul(weight)
                  .mul(mix(float(0.25), float(1), m.spec))
                  .mul(float(1).sub(glass))
                  .mul(occlusion),
              );
            // Glints only on the full inside of a pane (not its softer rim), so they never sparkle as single pixels.
            const core: ShaderNode = smoothstep(0.92, 0.99, m.spec).mul(weight);
            const glint: ShaderNode = pane.glint
              .mul(look.sunLight)
              .mul(gradeLight)
              .mul(look.glass.mul(core).mul(occlusion));
            const sky: ShaderNode = shadeSurface(
              sceneLitColour(pane.sky.mul(occlusion).mul(gradeLight), sceneMultiplier),
            );
            const relit: ShaderNode = mix(base, sky, reflectance)
              .add(shadeSurface(sceneLitColour(highlight, sceneMultiplier)))
              .add(shadeSurface(sceneLitColour(glint, sceneMultiplier)));
            result.assign(select(flatArt, result, vec4(relit.add(litGlow), litAlpha)));
            const isDecal: ShaderNode = step(0.5, aFlat).mul(float(1).sub(step(1.5, aFlat)));
            const crystal: ShaderNode = aFlags.w.mul(isDecal).mul(m.has);
            // Use colour-atlas pixels, not material pixels: material sidecars may have a different resolution.
            const hdScale: ShaderNode = this.hdScale;
            const crystalColour = groundCrystalColour(
              lit,
              m,
              crystal,
              texel.mul(hdScale),
              view,
              look,
              aAnchor.xz,
              (pixel) => sampleMaterial(materialPage, pixel.div(hdScale).div(atlasSize)),
              isUnlit,
            );
            result.assign(select(crystal.greaterThan(0), vec4(crystalColour.add(litGlow), litAlpha), result));
          }
          // Half-colour shadows respond to the look's darkness, length and softness. The infantry footprint keeps its
          // native shape and place; only its core opacity is the look's (1 = the original's solid black).
          If(
            isShadow.greaterThan(0.5).and(isInfantryShadow.greaterThan(0.5)).and(look.infantryShadow.notEqual(1)),
            () => {
              // infantryFootprintOpacity: art without its own contact shadow (code 2) keeps the look's shadow opacity.
              const bare: ShaderNode = step(1.5, aFlags.w);
              const opacity: ShaderNode = mix(
                look.infantryShadow,
                max(look.infantryShadow, look.shadowDarkness.mul(SHADOW_OPACITY).min(0.9)),
                bare,
              );
              result.assign(vec4(0, 0, 0, infantryAlpha.mul(opacity).min(1)));
            },
          );
          const shadowOpacity: ShaderNode = look.shadowDarkness.mul(SHADOW_OPACITY).min(0.9);
          If(isShadow.greaterThan(0.5).and(isInfantryShadow.lessThan(0.5)).and(look.shadowDarkness.notEqual(1)), () => {
            const alpha: ShaderNode = shadowCoverage.mul(shadowOpacity);
            result.assign(vec4(0, 0, 0, alpha));
          });
          If(softened(), () => {
            result.assign(vec4(0, 0, 0, penumbraCoverage(texel, coverage, px, py).mul(shadowOpacity)));
          });
          // Contact shade: soft darkening of the ground around a foundation.
          If(isContact.greaterThan(0.5), () => {
            const local: ShaderNode = vec2(px.div(60).add(py.div(30)), py.div(30).sub(px.div(60))).sub(
              foundationOrigin,
            );
            const shadeAlpha: ShaderNode = contactShade(local, aOcclusion.x, aOcclusion.y)
              .mul(look.occlusion)
              .mul(0.42)
              .toVar();
            If(look.contactShade.notEqual(1), () => {
              shadeAlpha.assign(shadeAlpha.mul(look.contactShade).min(0.85));
            });
            result.assign(vec4(0, 0, 0, shadeAlpha));
          });
          // Wet reflection: the lit art mirrored about its base line, on paved ground only, fading with distance.
          If(isReflection.greaterThan(0.5), () => {
            const rows: ShaderNode = reflectionRows();
            const qy: ShaderNode = rows.x.add(vCard.mul(rows.y.sub(rows.x)));
            const base: ShaderNode = baseRow(px);
            const below: ShaderNode = qy.sub(base);
            const tall: ShaderNode = max(base.sub(aParams.y), 8);
            // Wet paving mirrors only the lower part of what stands on it: the image fades within about a quarter of
            // the object's height (at most 42 engine px), sharpest in puddles.
            const fade: ShaderNode = exp(below.div(tall.mul(0.28).min(42)).negate()).mul(step(0, below));
            // Cell-centre class sampling prevents linear texture filtering from reflecting onto adjacent grass.
            const surface: ShaderNode = pavedAt(floor(positionWorld.xz).add(0.5), nodes);
            const puddle: ShaderNode = puddleNoise(positionWorld, float(1).sub(nodes.night));
            const strength: ShaderNode = look.reflections
              .mul(wet)
              .mul(surface)
              .mul(mix(float(0.1), float(0.22), puddle))
              .mul(fade);
            const alpha: ShaderNode = litAlpha
              .mul(strength)
              .min(WET_REFLECTION_MAX_OPACITY)
              .mul(weatherGroundClearAt(positionWorld.xz, nodes));
            result.assign(vec4(lit.mul(0.9), alpha));
          });
        });
        // Unlit palette colours of house-converter art skip what the engine skips for them: map and scene light, the
        // night grade, window glow and the enhanced look's relight, occlusion and highlights (shadows, contact shades
        // and reflections are other instance kinds and keep share 0). They are mixed in after the picture tint below.
        // Ore's authored self-light still bypasses map/night grading, but cloud cover is a surface shadow.
        // House-converter lamps remain emitted light and are mixed in separately below.
        If(isUnlit.greaterThan(0.5), () => {
          result.rgb.assign(shadeSurface(result.rgb));
        });
        unlitShareOut.assign(unlitShare);
        // Black shadow/contact RGB naturally darkens the already transformed receiver. Only cast-shadow coverage
        // fades under overcast (decorative rain/snow sun share, scene-event overcast); foundation contact shades and
        // infantry contact blobs keep their grounding role in every weather. Clear weather leaves this untouched.
        const sunShare = nodes.weatherSunShare.mul(nodes.sceneSunShadow);
        If(isShadow.greaterThan(0.5).and(isInfantryShadow.lessThan(0.5)).and(sunShare.notEqual(1)), () => {
          result.a.mulAssign(sunShare);
        });
        // Clear water: shadows on open water darken it to no less than about 0.94 of its brightness (the lit water
        // column still glows); the hard near-black bridge frames read as rendering faults against the lighter water.
        If(isShadow.greaterThan(0.5).and(nodes.clearWater.greaterThan(0.5)), () => {
          result.a.assign(
            mix(result.a, result.a.min(CLEAR_WATER_SHADOW_ALPHA), shadowOnClearWater(positionWorld.xz, nodes)),
          );
        });
        // The object's picture tint last: the game darkens, flashes and colours the whole finished picture. On the
        // unlit colours its light factor is already in unlitLevel (the converter ignores the intensity from 0.236 up
        // and never brightens them), so only the blitter's added colour applies there.
        const tintedLit: ShaderNode = applyObjectTint(result.rgb, aTint.x, aTint.y, grade.x, look.unlitBaseLight);
        const tintedUnlit: ShaderNode = applyObjectTint(unlitColour, float(1), aTint.y, 1, look.unlitBaseLight);
        const finished = mix(tintedLit, tintedUnlit, unlitShare).toVar();
        // Flat kinds are ground decals, shadows and reflections, not upright object pictures.
        If(aFlat.lessThan(0.5), () => {
          const source = finished.toVar();
          finished.assign(
            cloudToneNode(
              finished,
              finished,
              nodes.alive.gradeCoverage(footCoverage),
              nodes.cloudTone,
              nodes.night,
              true,
              float(0),
              positionWorld.y.sub(aAnchor.y).max(0),
            ),
          );
          If(treeOn, () => {
            finished.assign(
              cloudTreeToneNode(
                source,
                finished,
                nodes.alive.gradeCoverage(footCoverage),
                nodes.cloudTone,
                nodes.night,
                positionWorld.y.sub(aAnchor.y).max(0),
              ),
            );
          });
        });
        return vec4(finished, result.a.mul(bodyOpacity));
      })();
    const mainColour = colourNode();
    if (capture) {
      // Every vertex of an instance shares the anchor code, including across its SHP component pages.
      const code: ShaderNode = varying(
        attribute('spriteCaptureCode', 'float'),
        'objectDepthInstanceCode',
      ).setInterpolation('flat', 'either');
      this.captureCode = code;
      const kind: ShaderNode = varying(aFlat, 'objectDepthInstanceKind').setInterpolation('flat', 'either');
      material.colorNode = Fn(() => {
        // This object-group gate is recomputed for the actual capture target/camera. Main/mirror output and depth
        // use the original nodes unchanged. Ground-pass children never receive capture layers or this discard.
        If(capture.captureEnabled.greaterThan(0).and(code.equal(NOT_CAPTURED_CODE).or(kind.notEqual(0))), () =>
          Discard(),
        );
        return mainColour;
      })();
    } else material.colorNode = mainColour;

    bindUnlitSpriteMaterial(material, unlitWeight, nodes);

    const readOnlyMaterial = new MeshBasicNodeMaterial();
    readOnlyMaterial.name = 'ra2-sprites-read-only';
    readOnlyMaterial.transparent = true;
    readOnlyMaterial.blending = NormalBlending;
    readOnlyMaterial.alphaTest = material.alphaTest;
    readOnlyMaterial.positionNode = placement('readOnly');
    readOnlyMaterial.colorNode = colourNode();
    readOnlyMaterial.depthNode = cardDepth();
    readOnlyMaterial.depthWrite = false;
    bindUnlitSpriteMaterial(readOnlyMaterial, unlitWeight, nodes);

    const unitMaterial = new MeshBasicNodeMaterial();
    unitMaterial.name = 'ra2-sprites-ground-units';
    unitMaterial.transparent = true;
    unitMaterial.blending = NormalBlending;
    unitMaterial.alphaTest = material.alphaTest;
    unitMaterial.positionNode = placement('unit');
    unitMaterial.colorNode = material.colorNode;
    unitMaterial.depthNode = cardDepth();
    bindUnlitSpriteMaterial(unitMaterial, unlitWeight, nodes);

    const translucentMaterial = new MeshBasicNodeMaterial();
    translucentMaterial.name = 'ra2-sprites-translucent';
    translucentMaterial.transparent = true;
    translucentMaterial.blending = NormalBlending;
    translucentMaterial.alphaTest = material.alphaTest;
    translucentMaterial.positionNode = placement('translucent');
    translucentMaterial.colorNode = colourNode();
    translucentMaterial.depthNode = cardDepth();
    translucentMaterial.depthWrite = false;
    bindUnlitSpriteMaterial(translucentMaterial, unlitWeight, nodes);

    // Enhanced-look ground passes. In one draw call every ground decal wrote depth on the same plane (0.02 above the
    // ground), so coplanar decals z-fought: SHP shadows over contact shades, bibs and each other passed or failed by
    // rounding, and with shadows turning with the sun the pattern changed every minute of game time (whole shadows
    // popping, ladder stripes). The decals also sat 0.04 world units in front of the ground at their pixel, nearer
    // than an upright card's base (CARD_CLEARANCE 0.03), so a turned shadow hid the bottom rails of fences. With the
    // look on, the ground art is drawn in two passes before the cards (renderOrder just below this mesh's):
    //  - 'under': contact shades and decals (bibs, smudges, ore) in their draw order, without depth writes;
    //  - 'over': SHP shadows and wet reflections, depth-tested against a depth computed exactly from the pixel and the
    //    anchor's ground plane (identical for every instance on that plane), pulled forward by less than a card's
    //    clearance and by more for denser shadow (LessDepth): overlapping shadows darken a pixel once, a denser one
    //    may darken a fringe further, and nothing on the ground can hide a card.
    // The faithful look keeps the single pass (both ground passes are hidden, see HdRenderer).
    // The ground plane's depth under a pixel is affine in the pixel's coordinates and the plane's height for the
    // orthographic camera: depth = c0 + cx * x + cy * y + cY * height. The coefficients are set per draw from the
    // camera and target actually rendering (onBeforeRender below), so a pass with another camera (a reflection's
    // mirrored one) gets its own.
    const planeCoefficients = this.planeCoefficients;
    // 'overDepth' (pre-pass, no colour) and 'over' share this code, so both compute the same pull for one fragment.
    const planeDepth = (pass: 'overDepth' | 'over'): ShaderNode =>
      Fn(() => {
        // The anchor's height, snapped to 1/64 level so interpolation rounding can never split one plane in two.
        const level: ShaderNode = round(aAnchor.y.div(LEVEL_HEIGHT).mul(64)).div(64).mul(LEVEL_HEIGHT).toVar();
        // Shadows are ordered on the drawn ground under their pixel, not on their anchor's plane (SHADOW_GROUND_SEARCH):
        // every shadow over one pixel shares one ground depth and only its coverage step orders it ("darken once" keeps
        // the densest). On their anchors' planes two overlapping shadows of objects one level apart (trees on a slope)
        // were ordered by height instead: the faint penumbra fringe of the higher one won and blocked the dense shadow
        // of the lower one, which showed light gaps with straight edges (the fringe's frame rect; live XMP27T8 by day).
        // The same ground lets a shadow reach up a slope: on the anchor's plane, ground rising in front of it hid the
        // shadow along the terrain's cell edges (a 2:1 staircase; the engine draws it there, live XMP27T8 by day).
        // Ground beyond the search (a cliff far above the anchor) keeps the anchor's plane and still hides it.
        If(isShadow.greaterThan(0.5), () => {
          level.assign(
            groundRayHitNode(
              nodes.groundHeightGrid,
              nodes.groundHeightInfo,
              positionWorld,
              this.planeRay,
              level,
              SHADOW_GROUND_SEARCH,
              nodes.groundFrontMax,
            ),
          );
        });
        const c: ShaderNode = planeCoefficients;
        const ground: ShaderNode = c.x
          .add(c.y.mul(screenCoordinate.x))
          .add(c.z.mul(screenCoordinate.y))
          .add(c.w.mul(level));
        const texel = vec2(aRect.x.add(u.mul(aRect.z)), aRect.y.add(vCard.mul(aRect.w)));
        const indexedCoverage = frameCoverage(atlasPage, atlasSize, texel, aRect);
        const coverage = features.hd
          ? mix(indexedCoverage, max(indexedCoverage, texture(hdColour, texel.div(atlasSize)).a), isInfantryShadow)
          : indexedCoverage;
        const rankCoverage: ShaderNode = coverage.toVar('spriteShadowRankCoverage');
        // Ranking the unsoftened mask lets faint blurred leaves reject a denser later shadow, cutting light holes.
        // Keep taps inside the same branch as colour, so crisp shadows and infantry do not pay for the penumbra.
        If(softened(), () => {
          const px: ShaderNode = aParams.x.add(u.mul(aRect.z));
          const py: ShaderNode = aParams.y.add(vCard.mul(aRect.w));
          rankCoverage.assign(penumbraCoverage(texel, indexedCoverage, px, py));
        });
        // Ordinary shadows: pulled by the coverage actually drawn, in SHADOW_PULL_LEVELS steps (shadowGroundPull). The
        // pre-pass writes that pull for the densest one; the colour pass adds SHADOW_EXCLUSIVE_PULL, so only the first
        // shadow of the densest step darkens the pixel. Infantry retains its existing five coverage ranks, HD alpha and
        // solid-core ramp (it may darken a shadow).
        const ordinary: ShaderNode = float(GROUND_PULL.shadow[0])
          .add(
            floor(clamp(rankCoverage, 0, 1).mul(SHADOW_PULL_LEVELS).add(0.5)).mul(
              (GROUND_PULL.shadow[1] - GROUND_PULL.shadow[0]) / SHADOW_PULL_LEVELS,
            ),
          )
          .add(pass === 'over' ? SHADOW_EXCLUSIVE_PULL : 0);
        // A solid infantry core must pass an earlier half-colour shadow, even when its filtered coverage is only .22.
        // Keep this ahead of ordinary shadow coverage ranks and behind both wet reflections and upright card feet.
        const shadowPull: ShaderNode = select(
          isInfantryShadow.greaterThan(0.5),
          mix(
            float(GROUND_PULL.shadow[0]).add(
              floor(clamp(coverage, 0, 1).mul(4).add(0.5)).mul((GROUND_PULL.shadow[1] - GROUND_PULL.shadow[0]) / 4),
            ),
            GROUND_PULL.infantryCore,
            step(INFANTRY_SHADOW_RAMP.to, coverage),
          ),
          ordinary,
        ).toVar('spriteInfantryShadowPull');
        const range: ShaderNode = cameraFar.sub(cameraNear);
        const behind: ShaderNode = ground.add(float(0.05).div(range));
        if (pass === 'over') {
          const pull: ShaderNode = select(isReflection.greaterThan(0.5), float(GROUND_PULL.reflection), shadowPull);
          return ground.sub(pull.div(range));
        }
        // Pre-pass: only ordinary shadows the colour pass will draw (alpha test) write; everything else (reflections,
        // infantry footprints, transparent texels of the padded quad) lies behind the ground and fails the depth test,
        // so the pass leaves no depth where the colour pass leaves none.
        const opacity: ShaderNode = look.shadowDarkness.mul(SHADOW_OPACITY).min(0.9);
        const writes: ShaderNode = isShadow
          .greaterThan(0.5)
          .and(isInfantryShadow.lessThan(0.5))
          .and(clamp(rankCoverage, 0, 1).mul(opacity).greaterThanEqual(material.alphaTest));
        return select(writes, ground.sub(shadowPull.div(range)), behind);
      })();
    const passMaterial = (pass: GroundPass): MeshBasicNodeMaterial => {
      const m = new MeshBasicNodeMaterial();
      m.name = `ra2-sprites-${pass}`;
      m.transparent = true;
      m.blending = NormalBlending;
      m.alphaTest = material.alphaTest;
      m.positionNode = placement(pass);
      m.colorNode = colourNode();
      bindUnlitSpriteMaterial(m, unlitWeight, nodes);
      if (pass === 'under') {
        m.depthNode = cardDepth();
        m.depthWrite = false;
      } else {
        m.depthNode = planeDepth(pass === 'overDepth' ? 'overDepth' : 'over');
        m.depthFunc = LessDepth;
      }
      if (pass === 'overDepth') {
        // Depth only: the depth node itself rejects what the colour pass's alpha test would (see planeDepth), so the
        // pass skips the colour graph (and its penumbra taps) altogether.
        m.colorNode = vec4(0, 0, 0, 1);
        m.alphaTest = 0;
        m.colorWrite = false;
        m.blending = NoBlending;
      }
      return m;
    };
    this.materials = {
      main: material,
      readOnly: readOnlyMaterial,
      unit: unitMaterial,
      translucent: translucentMaterial,
      under: passMaterial('under'),
      overDepth: passMaterial('overDepth'),
      over: passMaterial('over'),
    };
    // Upright cards have an outline of their own for the frame's outline pass (silhouette.ts), one per draw point:
    // the cards of one object (a building's body and the animations at its draw point) share it. Decals, shadows,
    // contact shades and wet reflections belong to the ground.
    const silhouette = instanceSilhouette(aAnchor, float(1).sub(step(0.5, aFlat)));
    for (const one of Object.values(this.materials)) setSilhouette(one, silhouette);
  }
}

const spriteGraphs = new WeakMap<Ra2Cache, Map<string, SpriteGraph>>();
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

/** A number for an object that is part of a graph's shader (0 for none). */
function objectId(object: object | null | undefined): number {
  if (!object) return 0;
  let id = objectIds.get(object);
  if (!id) objectIds.set(object, (id = nextObjectId++));
  return id;
}

/** The graph for a cache and a set of features, built on first use (the graphs live as long as the cache). */
function spriteGraphFor(cache: Ra2Cache, features: SpriteGraphFeatures): SpriteGraph {
  let graphs = spriteGraphs.get(cache);
  if (!graphs) spriteGraphs.set(cache, (graphs = new Map()));
  const key = [
    features.hd ? `hd${features.paintSaturation < 1 ? features.paintSaturation : ''}` : 'indexed',
    features.hdSupersample ? 'supersample' : '',
    features.greyMask ? `greymask/${features.sampling.greyMask}` : '',
    features.windows ? 'windows' : '',
    features.materials ? 'materials' : '',
    objectId(features.capture),
    // The cache's depth template is read by the shader (its texture and size) and arrives with the type library,
    // after the map's own layers were built: layers made before and after it are different shaders.
    objectId(cache.depthTemplate),
    // Read by the shader as well; fixed for a cache's lifetime today, keyed so that a replaced one cannot be missed.
    objectId(cache.paletteAtlas),
    objectId(cache.mapLight),
    features.sampling.atlas,
    features.hd ? `${features.sampling.hd}/${features.sampling.remap}` : '',
    features.windows ? features.sampling.windows : '',
    features.materials ? features.sampling.materials : '',
  ].join('|');
  let graph = graphs.get(key);
  if (!graph) graphs.set(key, (graph = new SpriteGraph(cache, features)));
  return graph;
}

/**
 * Original SHP art as camera-facing cards. With the fixed orthographic camera a card of w x h pixels / PPU world units
 * covers exactly the pixels the engine would draw, so placement matches the original frame for frame. Colour comes
 * from the palette atlas at draw time (index 0 transparent, 16-31 house-remapped), which is also where HD
 * replacements will later plug in.
 */
/**
 * Atlas texel of a ground decal's frame (an SHP shadow drawn where the art puts it) over world ground point (x, z):
 * the engine pixel relative to the draw point (1 cell x = 30 px right and 15 down, 1 cell z = 30 px left and 15 down,
 * the inverse of the decal placement) moved into the frame's rect.
 */
/** Ground blocks of the shadow-probe index (cells a side), its key stride and the layer size from which it is built. */
const PROBE_BUCKET_CELLS = 8;
const PROBE_BUCKET_STRIDE = 1 << 16;
const PROBE_GRID_MIN = 24;
function probeBucket(x: number, z: number): number {
  return Math.floor(x / PROBE_BUCKET_CELLS) * PROBE_BUCKET_STRIDE + Math.floor(z / PROBE_BUCKET_CELLS);
}

export function shadowTexelAt(s: Pick<SpriteInstance, 'anchor' | 'frame'>, x: number, z: number): [number, number] {
  const gx = x - s.anchor.x;
  const gz = z - s.anchor.z;
  return [s.frame.rect[0] + 30 * (gx - gz) - s.frame.offset[0], s.frame.rect[1] + 15 * (gx + gz) - s.frame.offset[1]];
}

/**
 * Mean occupancy of the 3 x 3 texels around atlas texel (tx, ty) (fractional, texel centres at .5), texels outside the
 * frame `rect` empty: the CPU twin of the shadow coverage at a ground point, without the shader's B-spline weights.
 */
export function frameOccupancy(
  occupancy: Uint8Array,
  width: number,
  height: number,
  rect: readonly [number, number, number, number] | readonly number[],
  tx: number,
  ty: number,
): number {
  const cx = Math.floor(tx);
  const cy = Math.floor(ty);
  const [x0, y0, w, h] = rect as readonly number[];
  let sum = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const ky = cy + dy;
    if (ky < y0! || ky >= y0! + h! || ky < 0 || ky >= height) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const kx = cx + dx;
      if (kx < x0! || kx >= x0! + w! || kx < 0 || kx >= width) continue;
      if (occupancy[ky * width + kx]! > 0) sum++;
    }
  }
  return sum / 9;
}

/**
 * CPU occupancy (1 byte per texel, nonzero = an opaque palette index) of an indexed atlas: a data texture's own bytes
 * (one channel or the red of several), else its image drawn once onto an offscreen canvas; null when neither exists.
 */
export function readIndexedOccupancy(atlas: { texture: Texture; width: number; height: number }): Uint8Array | null {
  const { width, height } = atlas;
  const image = atlas.texture.image as
    { data?: ArrayLike<number>; width?: number; height?: number } | CanvasImageSource | null | undefined;
  const data = image && 'data' in image ? image.data : undefined;
  if (data && data.length >= width * height) {
    const channels = Math.max(1, Math.floor(data.length / (width * height)));
    const out = new Uint8Array(width * height);
    for (let i = 0; i < out.length; i++) out[i] = data[i * channels]! > 0 ? 1 : 0;
    return out;
  }
  if (!image || typeof OffscreenCanvas === 'undefined') return null;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image as CanvasImageSource, 0, 0);
    const pixels = context.getImageData(0, 0, width, height).data;
    const out = new Uint8Array(width * height);
    for (let i = 0; i < out.length; i++) out[i] = pixels[i * 4]! > 0 && pixels[i * 4 + 3]! > 0 ? 1 : 0;
    return out;
  } catch {
    return null;
  }
}

export class SpriteLayer {
  readonly mesh: InstancedQuad;
  /** Test-only sprite parts share every instance buffer; visible only when such a part exists. */
  readonly readOnlyMesh: InstancedQuad;
  /** Ground cards follow test-only parts, so a door cannot paint over a unit that passed the body. */
  readonly unitMesh: InstancedQuad;
  /** Translucent bodies follow native unit color, retaining depth tests without writing an opaque silhouette. */
  readonly translucentMesh: InstancedQuad;
  /**
   * The enhanced look's ground passes ('under', 'over'; children of `mesh`, shown by HdRenderer only while the look is
   * on). They share this layer's instance buffers.
   */
  readonly groundPasses: InstancedQuad[];
  /**
   * The enhanced look's depth-only pre-pass of ordinary SHP shadows ('overDepth', between 'under' and 'over'; shown
   * with the ground passes): it leaves the densest shadow's pull at every sample so the 'over' pass darkens once.
   */
  readonly shadowDepthPass: InstancedQuad;
  /**
   * Palette sprites' scene light level (display-referred instances bypass it) and the camera basis the cards face:
   * the uniforms of this layer's shader graph, shared by every layer of the same cache and features.
   */
  readonly light: SpriteGraph['light'];
  readonly cameraRight: SpriteGraph['cameraRight'];
  readonly cameraUp: SpriteGraph['cameraUp'];
  readonly toCamera: SpriteGraph['toCamera'];
  readonly capacity: number;
  private readonly anchor: DirtyAttribute;
  private readonly rect: DirtyAttribute;
  private readonly params: DirtyAttribute;
  /**
   * x: card/decal/shadow/contact/reflection (instanceCode); y: object light; z: map lighting class; w: bounded
   * traversal bias in world units for cards, ground-crystal weight for plain flat decals, or infantry shadow marker.
   * The second vec4 holds foundation width/height and draw-point offsets; width -1 selects an elevated deck.
   * Capture-enabled layers retain their relative anchor code at scalar 8. Two additional vec4s hold the native
   * depth mode/profile and owner offsets/pass (0 ordinary, 1 test-only, 2 ground unit, 3 + opacity translucent).
   * All attributes share one buffer: stride 16, or 17 with
   * capture, so native depth adds no vertex buffer (WebGPU allows eight).
   */
  private readonly flags: DirtyAttribute;
  private instances: readonly SpriteInstance[] = [];
  private readonly orderedCards: SpriteInstance[] = [];
  private instanceCount = 0;
  private readonly uploaded: SpriteInstance[] = [];
  /** Indexed atlas this layer reads frames from (its CPU copy backs groundShadowAt). */
  private readonly indexedAtlas: { texture: Texture; width: number; height: number };
  /** Occupancy of the indexed atlas on the CPU (1 byte per texel, 0 = empty); null when it cannot be read. */
  private atlasOccupancy: Uint8Array | null | undefined;
  /** Shadows that keep the art's own place (buildings, terrain objects) and their ground boxes, rebuilt lazily. */
  private probeShadows: SpriteInstance[] = [];
  private probeBoxes = new Float32Array(0);
  private probeDirty = true;
  /** Union of probeBoxes (min x, min z, max x, max z) and, for layers with many shadows, their indices by ground block. */
  private readonly probeBounds = new Float32Array(4);
  private probeGrid: Map<number, number[]> | null = null;
  /**
   * Whether the uploaded instances give each enhanced-look ground pass anything to draw: 'under' decals and contact
   * shades, 'over' SHP shadows and wet reflections, 'overDepth' ordinary (non-infantry) SHP shadows, the only ones that
   * pre-pass writes. A pass without any is left out of the frame (see the pass meshes' `visible`): its shader would
   * place every instance off the pass anyway, so the picture is the same, but each layer and pass is still a render
   * object with its own uniform updates and draw call. With the tree-shadow pre-pass every one of the ~50-60 sprite
   * layers of a busy six-player match cost three such draws, about two thirds of them empty (live XMP27T8, Build 13
   * round 3): about 2 ms of the page's thread per HD frame.
   */
  private readonly passContent = { under: false, overDepth: false, over: false };

  /** Current records; static layers keep these and their depth profiles until the layer itself changes. */
  getInstances(): readonly SpriteInstance[] {
    return this.instances;
  }

  /** `capacity` > instances.length reserves room for setInstances (live objects). */
  constructor(
    private readonly cache: Ra2Cache,
    instances: SpriteInstance[],
    capacity = instances.length,
    /** Indexed atlas to read frames from (a type-library page); defaults to the map cache's sprite atlas. */
    atlas: { texture: Texture; width: number; height: number } = {
      texture: cache.spriteAtlas,
      width: cache.manifest.spriteAtlas.width,
      height: cache.manifest.spriteAtlas.height,
    },
    /**
     * Optional HD version of the same atlas (same layout, normalized UVs unchanged at any scale): full-colour art with
     * house-paint pixels written as a grey ramp, plus a mask of those pixels (see packages/ra2-assets spriteHd).
     * Shadows keep using the indexed atlas.
     */
    hd: HdAtlas | null = null,
    /**
     * Lit-window mask over the same atlas (R = lit, G = variant; ra2-assets windows.ts), same normalized UVs as the
     * indexed and HD atlases. Null: no windows.
     */
    windows: Texture | null = null,
    /**
     * Material atlas over the same atlas (sprites@2x-normals.png: world normal, specular class, occlusion; see
     * spriteLook.ts), same normalized UVs; its pixel dimensions can differ from both colour and indexed atlases.
     * Null: the enhanced look has no per-pixel normals for this layer (shadows, contact shades and reflections still
     * follow it).
     */
    materials: SpriteMaterialAtlas | null = null,
    private readonly capture: TerrainDepth | null = null,
  ) {
    const nodes = cache.nodes ?? DEFAULT_ATMOSPHERE_NODES;
    const look = spriteLookFor(nodes);
    this.indexedAtlas = atlas;
    look.shadowProbes.add(this);
    this.capacity = Math.max(1, capacity, instances.length);
    const count = this.capacity;
    // Pack related fields into shared vertex buffers. Capacity never introduces an unused instance matrix.
    // Draw anchor, map-light sample and grade exemption share one buffer/attribute pair.
    // The picture tint (light factor, packed colour) rides in the same buffer: two more floats, no vertex buffer.
    this.anchor = new DirtyAttribute(new Float32Array(count * 8), 8);
    this.rect = new DirtyAttribute(new Float32Array(count * 4), 4);
    this.params = new DirtyAttribute(new Float32Array(count * 4), 4);
    const nativeOffset = capture ? 9 : 8;
    this.flags = new DirtyAttribute(new Float32Array(count * (nativeOffset + 8)), nativeOffset + 8);

    // The shader is the graph's, shared by every layer with the same features: this layer brings its instance
    // buffers (attributes of its geometry, read by name) and its pages (bound to the graph's slots before each draw).
    // Use colour-atlas pixels, not material pixels: material sidecars may have a different resolution.
    const hdScale = hd ? ((hd.color.image as { width?: number } | null)?.width ?? atlas.width) / atlas.width : 1;
    const graph = spriteGraphFor(cache, {
      hd: !!hd,
      hdSupersample: hdSupersampled(hd, hdScale),
      paintSaturation: hd ? (hd.paintSaturation ?? 1) : 1,
      greyMask: !!hd?.greyMask,
      windows: !!windows,
      materials: !!materials,
      capture,
      sampling: {
        atlas: samplingClass(atlas.texture),
        hd: hd ? samplingClass(hd.color) : 'filtered',
        remap: hd ? samplingClass(hd.remap) : 'filtered',
        greyMask: hd?.greyMask ? samplingClass(hd.greyMask) : 'filtered',
        windows: windows ? samplingClass(windows) : 'filtered',
        materials: materials ? samplingClass(materials.texture) : 'filtered',
      },
    });
    this.light = graph.light;
    this.cameraRight = graph.cameraRight;
    this.cameraUp = graph.cameraUp;
    this.toCamera = graph.toCamera;
    const geometry = instancedQuadGeometry();
    const anchors = this.anchor.interleaved();
    const flags = this.flags.interleaved();
    geometry.setAttribute('spriteAnchor', new InterleavedBufferAttribute(anchors, 3, 0));
    geometry.setAttribute('spriteLighting', new InterleavedBufferAttribute(anchors, 3, 3));
    geometry.setAttribute('spriteTint', new InterleavedBufferAttribute(anchors, 2, 6));
    geometry.setAttribute('spriteRect', this.rect);
    geometry.setAttribute('spriteParams', this.params);
    geometry.setAttribute('spriteFlags', new InterleavedBufferAttribute(flags, 4, 0));
    geometry.setAttribute('spriteOcclusion', new InterleavedBufferAttribute(flags, 4, 4));
    if (capture) geometry.setAttribute('spriteCaptureCode', new InterleavedBufferAttribute(flags, 1, 8));
    geometry.setAttribute('spriteNative', new InterleavedBufferAttribute(flags, 4, nativeOffset));
    geometry.setAttribute('spriteNativeOffset', new InterleavedBufferAttribute(flags, 4, nativeOffset + 4));
    const bind = (): void => {
      graph.atlasPage.value = atlas.texture;
      (graph.atlasSize.value as Vector2).set(atlas.width, atlas.height);
      graph.hdScale.value = hdScale;
      if (hd) {
        graph.hdColour.value = hd.color;
        graph.hdRemap.value = hd.remap;
        graph.hdGreyTolerance.value = hdGreyTolerance(hd);
        if (hd.greyMask) graph.hdGreyMask.value = hd.greyMask;
      }
      if (windows) graph.windowsPage.value = windows;
      if (materials) graph.materialPage.value = materials.texture;
    };
    /** This layer's material for one pass: the graph's, drawn with this layer's pages. */
    const own = (prototype: MeshBasicNodeMaterial, captured = false): MeshBasicNodeMaterial => {
      const material = slotMaterial(prototype, bind);
      if (captured && graph.captureCode) material.userData.objectDepthCodeNode = graph.captureCode;
      return material;
    };
    const quad = (prototype: MeshBasicNodeMaterial, name: string, captured = false): InstancedQuad => {
      const mesh = new InstancedQuad(own(prototype, captured), count, geometry);
      mesh.name = name;
      mesh.onBeforeRender = bindSlotsBeforeRender;
      return mesh;
    };
    const material = graph.materials;
    this.mesh = quad(material.main, 'ra2-sprites', true);
    this.mesh.renderOrder = 4;
    // A layer without instances leaves every pass (its children with it): three would still update its render
    // objects, uniforms and bindings in each pass before skipping the empty draw. Live views keep many such layers
    // (pages of prepared sidebar types, pages whose objects left the screen): measured in perf2's frozen busy frame
    // with the regrouped library and a prepared Soviet sidebar, 103 empty layers cost 4.0 ms of the page's thread per
    // frame (memfarm2). Warm frames still draw it (SpriteLookState.drawEmptyPasses), so its graphs are built.
    {
      let shown = true;
      const mesh = this.mesh;
      Object.defineProperty(mesh, 'visible', {
        get: () => shown && (mesh.instances > 0 || look.drawEmptyPasses),
        set: (value: boolean) => {
          shown = value;
        },
        configurable: true,
      });
    }

    this.readOnlyMesh = quad(material.readOnly, 'ra2-sprites-read-only');
    const main = this.mesh;
    Object.defineProperty(this.readOnlyMesh, 'renderOrder', {
      get: () => main.renderOrder + 0.001,
      set: () => {},
      configurable: true,
    });
    this.mesh.add(this.readOnlyMesh);

    this.unitMesh = quad(material.unit, 'ra2-sprites-ground-units', true);
    this.unitMesh.renderOrder = NATIVE_UNIT_RENDER_ORDER;
    this.mesh.add(this.unitMesh);

    this.translucentMesh = quad(material.translucent, 'ra2-sprites-translucent');
    this.translucentMesh.renderOrder = NATIVE_UNIT_RENDER_ORDER + 0.001;
    this.mesh.add(this.translucentMesh);

    // Just before this layer's own pass, whatever renderOrder its owner gives the layer later. Layers that share a
    // renderOrder (the object and cell layers of every atlas page) draw all their 'under' passes, then all their
    // shadow depth pre-passes, then all their 'over' passes: overlapping shadows of different pages darken once too.
    const passOrder = { under: -0.02, overDepth: -0.015, over: -0.01 } as const;
    const [under, shadowDepth, over] = (['under', 'overDepth', 'over'] as const).map((pass) => {
      const passMesh = quad(material[pass], `ra2-sprites-${pass}`);
      // Shown while the look is on (HdRenderer and warm-ups set `visible`) and this layer has something for the pass;
      // warm frames draw it either way (SpriteLookState.drawEmptyPasses).
      let shown = false;
      const content = this.passContent;
      Object.defineProperty(passMesh, 'visible', {
        get: () => shown && (content[pass] || look.drawEmptyPasses),
        set: (value: boolean) => {
          shown = value;
        },
        configurable: true,
      });
      Object.defineProperty(passMesh, 'renderOrder', {
        get: () => main.renderOrder + passOrder[pass],
        set: () => {},
        configurable: true,
      });
      this.mesh.add(passMesh);
      look.groundPasses.add(passMesh);
      if (pass !== 'under')
        // The ground plane's depth coefficients are set per draw from the camera and target actually rendering
        // (see SpriteGraph), so a pass with another camera (a reflection's mirrored one) gets its own.
        passMesh.onBeforeRender = (renderer, _scene, camera, _geometry, drawn) => {
          bindSlots(drawn);
          const target = renderer.getRenderTarget();
          if (target) planeSize.set(target.width, target.height);
          else renderer.getDrawingBufferSize(planeSize);
          groundPlaneDepth(camera as OrthographicCamera, planeSize.x, planeSize.y, graph.planeCoefficients.value);
          graph.planeRay.value.setFromMatrixColumn(camera.matrixWorld, 2).normalize();
        };
      return passMesh;
    });
    this.groundPasses = [under!, over!];
    this.shadowDepthPass = shadowDepth!;
    const lookPasses = [under!, shadowDepth!, over!];
    const passes = [this.readOnlyMesh, this.unitMesh, this.translucentMesh, ...lookPasses];
    this.mesh.material.addEventListener('dispose', () => {
      for (const passMesh of passes) passMesh.material.dispose();
    });
    this.mesh.addEventListener('dispose', () => {
      this.readOnlyMesh.dispose();
      this.unitMesh.dispose();
      this.translucentMesh.dispose();
      capture?.setCaptured(this.mesh, false);
      capture?.setCaptured(this.unitMesh, false);
      for (const passMesh of lookPasses) {
        look.groundPasses.delete(passMesh);
        passMesh.dispose();
      }
      look.shadowProbes.delete(this);
    });
    this.setInstances(instances);
  }

  /**
   * How much of the ground at world (x, y, z) lies under the shadow of a building or terrain object of this layer:
   * 0..1, the densest such shadow there (shadows darken once). Only shadows that keep the art's own shape and place
   * count (a building's, or a terrain object's: see followedShadowPoint and terrainShadowMatrix); the sun-turned
   * shadows of SHP units and infantry footprints do not. The ground point is taken back to the engine's screen pixel
   * relative to the shadow's draw point (the inverse of the decal placement: 1 cell x = 30 px right and 15 down, 1 cell
   * z = 30 px left and 15 down) and the frame's indexed mask is read there, averaged over the 3 x 3 texels around it
   * so a unit's shade changes smoothly at a shadow's edge. Shadows more than a level and a half above or below y are
   * other ground (a cliff top, a bridge deck) and do not count. A hidden layer, or one whose atlas cannot be read on
   * the CPU, reports 0. A page whose pixels went to the GPU without a CPU copy (the live library's pages) is read
   * again from its file, only its shadow frames, once (indexedMasks.ts); until that read is through it reports 0.
   */
  groundShadowAt(x: number, z: number, y: number): number {
    if (this.probeDirty) this.rebuildProbe();
    const boxes = this.probeBoxes;
    const shadows = this.probeShadows;
    if (shadows.length === 0) return 0;
    // Every vehicle asks every layer every frame: most layers have no such shadow near the point at all.
    const bounds = this.probeBounds;
    if (x < bounds[0]! || z < bounds[1]! || x > bounds[2]! || z > bounds[3]!) return 0;
    const bucket = this.probeGrid?.get(probeBucket(x, z));
    if (this.probeGrid && !bucket) return 0;
    if (!this.layerShown()) return 0;
    const occupancy = this.occupancy();
    // A page uploaded straight from its decoded bitmap keeps no pixels on the CPU (every live library page): its
    // shadow frames are read again from the page's file, a rectangle at a time (indexedMasks.ts).
    const source = occupancy ? undefined : indexedSourceOf(this.indexedAtlas.texture);
    if (!occupancy && !source) return 0;
    const { width, height } = this.indexedAtlas;
    let best = 0;
    const count = bucket ? bucket.length : shadows.length;
    for (let n = 0; n < count; n++) {
      const i = bucket ? bucket[n]! : n;
      const o = i * 4;
      if (x < boxes[o]! || z < boxes[o + 1]! || x > boxes[o + 2]! || z > boxes[o + 3]!) continue;
      const s = shadows[i]!;
      if (Math.abs(y - s.anchor.y) > LEVEL_HEIGHT * 1.5) continue;
      const [tx, ty] = shadowTexelAt(s, x, z);
      const rect = s.frame.rect;
      if (occupancy) best = Math.max(best, frameOccupancy(occupancy, width, height, rect, tx, ty));
      else {
        const mask = indexedRectMasks.get(source!, rect);
        if (!mask) continue; // being read: counts from a frame or two later
        const [x0, y0, w, h] = rect;
        best = Math.max(best, frameOccupancy(mask, w!, h!, [0, 0, w!, h!], tx - x0!, ty - y0!));
      }
      if (best >= 1) break;
    }
    return best;
  }

  private layerShown(): boolean {
    let object: Object3D | null = this.mesh;
    while (object) {
      if (!object.visible) return false;
      if (!object.parent) return (object as Object3D & { isScene?: boolean }).isScene === true;
      object = object.parent;
    }
    return false;
  }

  private occupancy(): Uint8Array | null {
    if (this.atlasOccupancy === undefined) this.atlasOccupancy = readIndexedOccupancy(this.indexedAtlas);
    return this.atlasOccupancy;
  }

  private rebuildProbe(): void {
    this.probeDirty = false;
    const list: SpriteInstance[] = [];
    for (const s of this.instances) {
      if (!s.shadow || s.infantryShadow) continue;
      if (!s.painter?.foundation && !s.terrainShadow) continue;
      list.push(s);
    }
    this.probeShadows = list;
    const boxes = (this.probeBoxes = new Float32Array(list.length * 4));
    list.forEach((s, i) => {
      const [, , w, h] = s.frame.rect;
      const [ox, oy] = s.frame.offset;
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (const px of [ox - 1, ox + w + 1]) {
        for (const py of [oy - 1, oy + h + 1]) {
          const gx = px / 60 + py / 30;
          const gz = py / 30 - px / 60;
          minX = Math.min(minX, gx);
          maxX = Math.max(maxX, gx);
          minZ = Math.min(minZ, gz);
          maxZ = Math.max(maxZ, gz);
        }
      }
      boxes.set([s.anchor.x + minX, s.anchor.z + minZ, s.anchor.x + maxX, s.anchor.z + maxZ], i * 4);
    });
    const bounds = this.probeBounds;
    bounds[0] = bounds[1] = Infinity;
    bounds[2] = bounds[3] = -Infinity;
    for (let o = 0; o < boxes.length; o += 4) {
      bounds[0] = Math.min(bounds[0], boxes[o]!);
      bounds[1] = Math.min(bounds[1], boxes[o + 1]!);
      bounds[2] = Math.max(bounds[2], boxes[o + 2]!);
      bounds[3] = Math.max(bounds[3], boxes[o + 3]!);
    }
    // A map's terrain objects are thousands of shadows in one layer: bucket them by ground block, indices ascending,
    // so a probe walks the few boxes that can hold its point in the same order as the full list.
    this.probeGrid = null;
    if (list.length > PROBE_GRID_MIN) {
      const grid = new Map<number, number[]>();
      for (let i = 0; i < list.length; i++) {
        const o = i * 4;
        const x0 = Math.floor(boxes[o]! / PROBE_BUCKET_CELLS);
        const z0 = Math.floor(boxes[o + 1]! / PROBE_BUCKET_CELLS);
        const x1 = Math.floor(boxes[o + 2]! / PROBE_BUCKET_CELLS);
        const z1 = Math.floor(boxes[o + 3]! / PROBE_BUCKET_CELLS);
        if (!Number.isFinite(x0 + z0 + x1 + z1) || (x1 - x0 + 1) * (z1 - z0 + 1) > 4096) {
          this.probeGrid = null;
          return;
        }
        for (let bz = z0; bz <= z1; bz++)
          for (let bx = x0; bx <= x1; bx++) {
            const key = bx * PROBE_BUCKET_STRIDE + bz;
            const bucket = grid.get(key);
            if (bucket) bucket.push(i);
            else grid.set(key, [i]);
          }
      }
      this.probeGrid = grid;
    }
  }

  /** With unchanged membership/metadata, interpolation only updates the retained records and skips ordering. */
  setInstances(instances: readonly SpriteInstance[], reorder = true): void {
    this.instances = instances;
    this.probeDirty = true;
    const cards = this.orderedCards;
    // Instanced meshes are not sorted by Three. Back-to-front within each page preserves soft-edge blending;
    // physical fragment depth resolves opaque overlaps between pages and voxel meshes independently of draw calls.
    if (reorder || instances.length !== this.instanceCount) {
      cards.length = 0;
      for (const instance of instances) if (instanceRank(instance) === 3) cards.push(instance);
      cards.sort(compareCards);
    }
    this.instanceCount = instances.length;
    // Stable partition by rank: the former stable sort's exact order, without a copied/sorted array.
    let count = 0;
    let readOnly = false;
    let units = false;
    let translucent = false;
    let under = false;
    let over = false;
    let ordinaryShadow = false;
    for (let rank = 0; rank < 4 && count < this.capacity; rank++) {
      const list = rank === 3 ? cards : instances;
      for (let j = 0; j < list.length && count < this.capacity; j++) {
        const s = list[j]!;
        if (instanceRank(s) !== rank) continue;
        const i = count++;
        if (this.capture) this.uploaded[i] = s;
        const code = instanceCode(s);
        under ||= code === 1 || code === 3;
        over ||= code === 2 || code === 4;
        ordinaryShadow ||= code === 2 && !s.infantryShadow;
        this.anchor.setXYZ(i, s.anchor.x, s.anchor.y, s.anchor.z);
        this.anchor.setComponent(i, 3, s.lightSample?.[0] ?? s.anchor.x);
        this.anchor.setComponent(i, 4, s.lightSample?.[1] ?? s.anchor.z);
        this.anchor.setComponent(
          i,
          5,
          (s.gradeExempt ? 1 : 0) + (s.indexedHousePaint ? 2 : 0) + (s.houseConverter ? 4 : 0) + (s.windSway ? 8 : 0),
        );
        const tinted = !s.shadow && !s.kind;
        this.anchor.setComponent(i, 6, tinted ? (s.tintLight ?? 1) : 1);
        this.anchor.setComponent(i, 7, tinted ? (s.tintColour ?? 0) : 0);
        this.rect.setXYZW(i, s.frame.rect[0], s.frame.rect[1], s.frame.rect[2], s.frame.rect[3]);
        this.params.setXYZW(i, s.frame.offset[0], s.frame.offset[1], paletteRowOf(this.cache, s.palette), s.push);
        this.flags.setXYZW(
          i,
          instanceCode(s),
          s.light ?? 1,
          s.unlit ? 3 : LIGHTING_CODE[s.lighting ?? 'ambient'],
          instanceCode(s) === 1
            ? Math.max(0, Math.min(1, s.glint ?? 0))
            : s.shadow && s.infantryShadow
              ? s.infantryBare
                ? 2
                : 1
              : s.shadow && s.terrainShadow
                ? -1
                : s.flat || s.shadow || s.kind
                  ? 0
                  : s.painter
                    ? spritePainterBias(s.painter, s.painterPart)
                    : (s.tieBias ?? 0),
        );
        const foundation = s.painter?.foundation;
        const dx = foundation ? s.anchor.x - s.painter!.x : 0;
        const dz = foundation ? s.anchor.z - s.painter!.z : 0;
        if (this.capture) this.flags.setComponent(i, 8, NOT_CAPTURED_CODE);
        this.flags.setComponent(i, 4, s.deckHeight !== undefined ? -1 : (foundation?.[0] ?? 0));
        this.flags.setComponent(i, 5, s.deckHeight ?? foundation?.[1] ?? 0);
        this.flags.setComponent(i, 6, dx - dz);
        this.flags.setComponent(i, 7, -dx - dz);
        const native = !s.flat && !s.shadow && !s.kind ? s.nativeDepth : undefined;
        const at = this.capture ? 9 : 8;
        this.flags.setComponent(i, at, native?.mode === 'body' ? 1 : native?.mode === 'ground' ? 2 : native ? 3 : 0);
        this.flags.setComponent(
          i,
          at + 1,
          native?.mode === 'body' ? native.origin[0] : native?.mode === 'card' ? native.bottom : 0,
        );
        this.flags.setComponent(
          i,
          at + 2,
          native?.mode === 'body' ? native.origin[1] : native?.mode === 'card' ? native.bonus : 0,
        );
        this.flags.setComponent(
          i,
          at + 3,
          native?.mode === 'body' ? native.base : native?.mode === 'ground' ? native.bonus : 0,
        );
        this.flags.setComponent(i, at + 4, native?.offset?.[0] ?? 0);
        this.flags.setComponent(i, at + 5, native?.offset?.[1] ?? 0);
        this.flags.setComponent(i, at + 6, native?.anchorPush ?? 0);
        const opacity = instanceCode(s) === 0 ? Math.max(0, Math.min(1, s.opacity ?? 1)) : 1;
        const blending = opacity < 1;
        const testOnly = !blending && s.depthWrite === false && instanceCode(s) === 0;
        const unit = !testOnly && native?.mode === 'card' && !native.writer && !foundation;
        this.flags.setComponent(i, at + 7, blending ? 3 + opacity : testOnly ? 1 : unit ? 2 : 0);
        readOnly ||= testOnly;
        units ||= !blending && unit;
        translucent ||= blending;
      }
    }
    if (this.capture) this.uploaded.length = count;
    // Every pass draws the layer's one geometry: its instance count is theirs.
    this.mesh.instances = count;
    this.readOnlyMesh.visible = readOnly;
    this.unitMesh.visible = units;
    this.translucentMesh.visible = translucent;
    this.passContent.under = under;
    this.passContent.over = over;
    this.passContent.overDepth = ordinaryShadow;
    this.anchor.flush();
    this.rect.flush();
    this.params.flush();
    this.flags.flush();
  }
  /** Update only the retained anchor code; main/mirror colours and surface depth are unchanged. */
  updateCaptureCodes(codeFor: (instance: SpriteInstance) => number): void {
    if (!this.capture) return;
    let captured = false;
    let unitsCaptured = false;
    for (let i = 0; i < this.uploaded.length; i++) {
      const instance = this.uploaded[i]!;
      const value =
        instanceCode(instance) === 0 && instance.depthWrite !== false && (instance.opacity ?? 1) >= 1
          ? codeFor(instance)
          : NOT_CAPTURED_CODE;
      this.flags.setComponent(i, 8, value);
      captured ||= value !== NOT_CAPTURED_CODE;
      unitsCaptured ||=
        value !== NOT_CAPTURED_CODE &&
        instance.nativeDepth?.mode === 'card' &&
        !instance.nativeDepth.writer &&
        !instance.painter?.foundation;
    }
    this.flags.flush();
    this.capture.setCaptured(this.mesh, captured);
    this.capture.setCaptured(this.unitMesh, unitsCaptured);
  }
}

function compareCards(a: SpriteInstance, b: SpriteInstance): number {
  if (a.painter && b.painter)
    return comparePainterOrder(a.painter, b.painter) || (a.painterPart ?? 0) - (b.painterPart ?? 0);
  if (a.painter || b.painter) return Number(!!a.painter) - Number(!!b.painter);
  return a.anchor.x + a.anchor.z - b.anchor.x - b.anchor.z;
}

/**
 * World anchor for a map object's engine draw point: the projected top corner of its cell plus `drawOffset`, lifted
 * back onto the ground plane at the object's level so the card sits where the engine draws it.
 */
export function objectAnchor(object: MapObject, out = new Vector3()): Vector3 {
  const sx = (object.x - object.y) * 30;
  const sy = (object.x + object.y) * 15 - object.z * 15;
  const dx = object.drawOffset?.[0] ?? 0;
  const dy = object.drawOffset?.[1] ?? 15;
  const diff = (sx + dx) / 30;
  const sum = (sy + dy + object.z * 15) / 15;
  return out.set((sum + diff) / 2, object.z * LEVEL_HEIGHT, (sum - diff) / 2);
}
