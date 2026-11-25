import { loadBlockVariant, type BlockFormat, type CompressedSource } from '../compressedTexture';
import {
  ClampToEdgeWrapping,
  DataTexture,
  DataArrayTexture,
  FloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  NearestFilter,
  NoColorSpace,
  RGBAFormat,
  RedFormat,
  Texture,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import { decodeShadowLayers } from './projectionShadowDecode';
import type { ShadowDecodeReply, ShadowDecodeRequest } from './projectionShadowWorker';
import { DEFAULT_ATMOSPHERE_NODES, type AtmosphereNodes } from '../atmosphere';
import { textureSlot } from '../materialSlots';
import { groupFrameUniforms, groupVoxelPartInputs } from '../uniformGroups';
import {
  chargeEmissionLevel,
  houseToneCoefficients,
  parseVoxelProjectionIndex,
  parseVoxelProjectionManifest,
  turretChargeVariantCandidates,
  type ProjectionPartManifest,
  type ProjectionPartName,
  type VoxelProjectionManifest,
} from './voxelProjectionMath';

/**
 * One part's redraw atlas and the numbers that go with it. None of it is written into shader text: the shader reads
 * the atlases, the frame table and the numbers from the slots of VoxelProjectionInputs, so every part draws with the
 * same shader and the GPU compiles one pipeline for all of them. (The Jacobian and the atlas size as literals gave
 * each of the 92 library types a shader module and a render pipeline of its own, compiled when its first unit was
 * drawn, per pass.)
 */
export interface VoxelProjectionPart {
  manifest: VoxelProjectionManifest;
  spec: ProjectionPartManifest;
  colour: Texture;
  paint: Texture;
  shadow?: DataArrayTexture;
  emission?: Texture;
  /**
   * Frame table, read with texel loads: column k is bake frame k, row 0 its pivot (x, y), row 1 its rect (x, y,
   * width, height), in atlas pixels. PROJECTION_TABLE_FRAMES columns whatever the manifest's frame count.
   */
  frameTable: DataTexture;
}

interface PreparedProjectionUniforms {
  shadow: DataArrayTexture;
  emission: Texture;
  emissionTint: Vector3;
  jacobianX: Vector3;
  jacobianY: Vector3;
  atlasSize: Vector2;
  exposure: number;
  cutout: number;
  baked: number;
  toneEnabled: number;
  toneLightness: Vector3;
  toneChroma: Vector2;
  toneGamma: number;
  toneHue: Vector4;
  frameCount: number;
  facingStep: number;
  frameAngle: number;
}

const preparedParts = new WeakMap<VoxelProjectionPart, PreparedProjectionUniforms>();

function prepareProjectionPart(part: VoxelProjectionPart): PreparedProjectionUniforms {
  let prepared = preparedParts.get(part);
  if (prepared) return prepared;
  const { manifest, spec } = part;
  const emissionTint = part.emission && spec.emission ? spec.emission.tint : [0, 0, 0];
  const tone = manifest.house?.tone;
  const coefficients = tone ? houseToneCoefficients(tone) : { lightness: [0, 1, 1], chroma: [1, 0] };
  const hue = tone?.hue ?? [0, 90, 0, 1];
  prepared = {
    shadow: part.shadow ?? emptyShadow(),
    emission: part.emission ?? emptyEmission(),
    emissionTint: new Vector3().fromArray(emissionTint),
    jacobianX: new Vector3().fromArray(manifest.jacobian[0]),
    jacobianY: new Vector3().fromArray(manifest.jacobian[1]),
    atlasSize: new Vector2().fromArray(spec.size),
    exposure: manifest.exposure ?? 1,
    cutout: manifest.cutout ?? 0,
    baked: manifest.shading === 'baked' ? 1 : 0,
    toneEnabled: tone ? 1 : 0,
    toneLightness: new Vector3().fromArray(coefficients.lightness),
    toneChroma: new Vector2().fromArray(coefficients.chroma),
    toneGamma: tone?.gamma ?? 1,
    toneHue: new Vector4((hue[0] * Math.PI) / 180, (hue[1] * Math.PI) / 180, (hue[2] * Math.PI) / 180, hue[3]),
    frameCount: manifest.frames,
    facingStep: manifest.facingStep,
    frameAngle: (manifest.facingStep * 2 * Math.PI) / 256,
  };
  preparedParts.set(part, prepared);
  return prepared;
}

/**
 * The slots a projected material's shader reads a part from (see materialSlots.ts): two atlases, the frame table and
 * the part's numbers. One instance per shader graph; `bind` writes a part into it before an object is drawn.
 */
export class VoxelProjectionInputs {
  private boundPart: VoxelProjectionPart | null = null;
  readonly colour = textureSlot('filtered');
  readonly paint = textureSlot('filtered');
  readonly shadow = textureSlot(emptyShadow());
  readonly emission = textureSlot(emptyEmission());
  readonly frameTable = textureSlot(emptyFrameTable());
  /** Linear RGB tint of `emission` (zeros when the bound part has no active emission mask). */
  readonly emissionTint = uniform(new Vector3(0, 0, 0));
  /** Rows of the bake's screen Jacobian (atlas pixels per world unit). */
  readonly jacobianX = uniform(new Vector3());
  readonly jacobianY = uniform(new Vector3());
  /** Atlas size in pixels. */
  readonly atlasSize = uniform(new Vector2(1, 1));
  /** Page exposure (see VoxelProjectionManifest.exposure); 1 for pages stored without headroom. */
  readonly exposure = uniform(1);
  /** Zero disables discarding, including samples outside a page rect. */
  readonly cutout = uniform(0);
  /** 1 for pages with baked form light (VoxelProjectionManifest.shading), which skip the mesh form terms. */
  readonly baked = uniform(0);
  /** Per-part paint encoding and OKLab tone; values never specialise the shared shader graph. */
  readonly toneEnabled = uniform(0);
  /** OKLab lightness a + b * L**p as (a, b, p) and chroma factor c0 + c1 * L' as (c0, c1). */
  readonly toneLightness = uniform(new Vector3(0, 1, 1));
  readonly toneChroma = uniform(new Vector2(1, 0));
  readonly toneGamma = uniform(1);
  /** Hue band (centre, half width, shift) in radians and lightness factor; shift 0 and factor 1 = no band. */
  readonly toneHue = uniform(new Vector4(0, Math.PI / 2, 0, 1));
  /** Bake frames per turn, facing units (of 256) between two frames, and the same step in radians. */
  readonly frameCount = uniform(16);
  readonly facingStep = uniform(16);
  readonly frameAngle = uniform(Math.PI / 8);

  constructor() {
    groupVoxelPartInputs(this);
  }

  bind(part: VoxelProjectionPart): void {
    if (this.boundPart === part) return;
    this.boundPart = part;
    const prepared = prepareProjectionPart(part);
    this.colour.value = part.colour;
    this.paint.value = part.paint;
    this.shadow.value = prepared.shadow;
    this.emission.value = prepared.emission;
    this.frameTable.value = part.frameTable;
    (this.emissionTint.value as Vector3).copy(prepared.emissionTint);
    (this.jacobianX.value as Vector3).copy(prepared.jacobianX);
    (this.jacobianY.value as Vector3).copy(prepared.jacobianY);
    (this.atlasSize.value as Vector2).copy(prepared.atlasSize);
    this.exposure.value = prepared.exposure;
    this.cutout.value = prepared.cutout;
    this.baked.value = prepared.baked;
    this.toneEnabled.value = prepared.toneEnabled;
    (this.toneLightness.value as Vector3).copy(prepared.toneLightness);
    (this.toneChroma.value as Vector2).copy(prepared.toneChroma);
    this.toneGamma.value = prepared.toneGamma;
    (this.toneHue.value as Vector4).copy(prepared.toneHue);
    this.frameCount.value = prepared.frameCount;
    this.facingStep.value = prepared.facingStep;
    this.frameAngle.value = prepared.frameAngle;
  }
}

export interface VoxelProjectionAsset {
  manifest: VoxelProjectionManifest;
  parts: { body?: VoxelProjectionPart; turret?: VoxelProjectionPart };
  /**
   * The same asset with the colour pages of a named variant (ProjectionPartManifest.variants), for every variant a
   * part names and whose page loaded. Parts without that variant are the base parts themselves, so they keep their
   * materials.
   */
  variants?: Map<string, VoxelProjectionAsset>;
}

/** Building bodies use sprites; their voxel projection manifests only require the turret atlas. */
export function manifestPartsFor(type: string): ProjectionPartName[] {
  return type.endsWith(':turret') ? ['turret'] : ['body'];
}

/** Columns of a frame table: the largest frame count a manifest may have. */
export const PROJECTION_TABLE_FRAMES = 32;

function frameTableTexture(data: Float32Array): DataTexture {
  const table = new DataTexture(data, PROJECTION_TABLE_FRAMES, 2, RGBAFormat, FloatType);
  table.colorSpace = NoColorSpace;
  table.magFilter = table.minFilter = NearestFilter;
  table.generateMipmaps = false;
  table.flipY = false;
  table.needsUpdate = true;
  return table;
}

/** What the frame-table slot holds before the first part is bound: the same kind of texture, all zeros. */
let noFrames: DataTexture | null = null;
function emptyFrameTable(): DataTexture {
  return (noFrames ??= frameTableTexture(new Float32Array(PROJECTION_TABLE_FRAMES * 2 * 4)));
}

/** The frame table of a part as float texels (see VoxelProjectionPart.frameTable). */
export function projectionFrameTable(spec: ProjectionPartManifest): DataTexture {
  const data = new Float32Array(PROJECTION_TABLE_FRAMES * 2 * 4);
  spec.frames.forEach((frame, k) => {
    if (k >= PROJECTION_TABLE_FRAMES) return;
    data.set(frame.pivot, k * 4);
    data.set(frame.rect, (PROJECTION_TABLE_FRAMES + k) * 4);
  });
  return frameTableTexture(data);
}

/** Frame tables are texel loads, so only the two colour and two paint atlas reads cost filtered texture samples. */
export function createVoxelProjectionPart(
  manifest: VoxelProjectionManifest,
  name: ProjectionPartName,
  colour: Texture,
  paint: Texture,
  shadow?: DataArrayTexture,
  emission?: Texture,
): VoxelProjectionPart {
  const spec = manifest.parts[name];
  if (!spec) throw new Error(`Missing projection part: ${name}`);
  const part: VoxelProjectionPart = {
    manifest,
    spec,
    colour,
    paint,
    shadow,
    ...(emission ? { emission } : {}),
    frameTable: projectionFrameTable(spec),
  };
  prepareProjectionPart(part);
  return part;
}

/** Object light level of the XMP29U2 noon bakes (see VoxelProjectionState.levelRef). */
export const VOXEL_PROJECTION_LEVEL_REF = 1.7;
/** Default mip LOD bias magnitude for the projected redraw atlases (see VoxelProjectionState.sharpen). */
export const VOXEL_PROJECTION_SHARPEN = 0.5;

export class VoxelProjectionState {
  readonly relight = uniform(0);
  readonly blend = uniform(1);
  readonly strength = uniform(1);
  /** Linear-light gain and saturation of the redraw before the engine's light level (review/grading knobs). */
  readonly gain = uniform(1);
  readonly saturation = uniform(1);
  /**
   * Negative mip LOD bias (in levels) for the redraw atlases. The redraws are drawn about three times larger than the
   * game shows them, so trilinear filtering lands between mips and softens the invented detail; a half-level bias
   * keeps edges and highlights crisp at game scale without visible shimmer.
   */
  readonly sharpen = uniform(VOXEL_PROJECTION_SHARPEN);
  /** Mesh-normal form shading (0..1) and camera glint strength applied to the projected house paint only. */
  readonly paintShade = uniform(0.85);
  readonly paintSpec = uniform(0.5);
  /**
   * Form light for the whole redraw (not only house paint). formShade multiplies the redraw by the smooth mesh's
   * Lambert term against the current sun (normalised to 1 at n.l = 0.65), formAO applies the mesh's voxel occlusion
   * (crevices, the hull under the turret), spec adds a luminance-gated Blinn-Phong glint toward the iso camera, and
   * contrast is a hue-preserving luminance power around linear mid grey (full strength below it, about a third above
   * it so light hulls do not clip). formShade:0,formAO:0,spec:0,contrast:1 is the plain projection.
   *
   * The pages are tone-locked to the voxel designs, which already carry the engine's own facing-dependent shade, so
   * the three multiplying terms are kept mild. Measured against the original's frozen frames (20 vehicle types at
   * four facings on a temperate, a snow and a lunar map, ships on water): formAO 0.75 / contrast 1.35 put 5 to 7
   * points more hull pixels below luma 40 than the original shows (13 points on ships) and lowered the hull median by
   * 5 %; the Lambert term at 0.85 added a facing- and map-dependent 2 to 4 points on top (7 points at one facing under
   * the lunar sun). 0.7 / 0.25 / 1.15 centre the dark share (median difference about +1 point) and keep the Lambert
   * term, the glint and a little occlusion as the vehicles' form; the glint alone is worth 8 % of the hull median.
   */
  readonly formShade = uniform(0.7);
  readonly formAO = uniform(0.25);
  readonly spec = uniform(0.5);
  readonly contrast = uniform(1.15);
  /**
   * Light level the redraws were baked under. The bakes are screenshots of the engine look, so their colours already
   * carry the bake map's object light level; the projected colour is scaled by level / levelRef instead of level.
   * 1.7 matches the median brightness of the XMP29U2 noon bakes (measured in Chrome against the redraw frames).
   */
  readonly levelRef = uniform(VOXEL_PROJECTION_LEVEL_REF);
  readonly libraries = new Map<string, VoxelProjectionLibrary>();

  constructor() {
    groupFrameUniforms(this);
  }
}

const states = new WeakMap<AtmosphereNodes, VoxelProjectionState>();
export function voxelProjectionFor(nodes: AtmosphereNodes = DEFAULT_ATMOSPHERE_NODES): VoxelProjectionState {
  let state = states.get(nodes);
  if (!state) {
    state = new VoxelProjectionState();
    states.set(nodes, state);
  }
  return state;
}

/** No colour conversion or Y flip at upload: the shader decodes sRGB exactly like the engine LUT. */
async function loadAtlas(
  url: string,
  size: readonly number[],
  signal: AbortSignal,
  red = false,
  variants?: CompressedSource[],
  formats: readonly BlockFormat[] = [],
): Promise<Texture> {
  if (variants?.length && formats.length) {
    const compressed = await loadBlockVariant(
      url.slice(0, url.lastIndexOf('/')),
      variants,
      formats,
      NoColorSpace,
      size,
      signal,
    );
    if (compressed) return compressed;
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
    imageOrientation: 'none',
  });
  if (signal.aborted || bitmap.width !== size[0] || bitmap.height !== size[1]) {
    bitmap.close();
    throw new Error(`${url}: cancelled or atlas dimensions differ from manifest`);
  }
  const texture = new Texture(bitmap);
  texture.colorSpace = NoColorSpace;
  if (red) texture.format = RedFormat;
  texture.flipY = false;
  texture.premultiplyAlpha = false;
  texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  // Keep PNG decode bytes for the existing context-reupload path; the owning library releases them.
  texture.addEventListener('dispose', () => bitmap.close());
  return texture;
}

/** Every distinct texture of an asset and its variants, in part order. */
export function projectionTextures(asset: VoxelProjectionAsset): Texture[] {
  const textures = new Set<Texture>();
  const add = (parts: VoxelProjectionAsset['parts']) => {
    for (const part of Object.values(parts)) {
      if (!part) continue;
      textures.add(part.colour);
      textures.add(part.paint);
      if (part.shadow) textures.add(part.shadow);
      if (part.emission) textures.add(part.emission);
      textures.add(part.frameTable);
    }
  };
  add(asset.parts);
  for (const variant of asset.variants?.values() ?? []) add(variant.parts);
  return [...textures];
}

/** Array binding type is identical for absent and enabled assets; white preserves the old look exactly. */
let neutralShadow: DataArrayTexture | undefined;
function emptyShadow(): DataArrayTexture {
  if (!neutralShadow) neutralShadow = shadowTexture(new Uint8Array(8).fill(255), 1, 1);
  return neutralShadow;
}

let neutralEmission: DataTexture | undefined;
function emptyEmission(): DataTexture {
  if (!neutralEmission) {
    neutralEmission = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, RGBAFormat, UnsignedByteType);
    neutralEmission.colorSpace = NoColorSpace;
    neutralEmission.flipY = false;
    neutralEmission.wrapS = neutralEmission.wrapT = ClampToEdgeWrapping;
    neutralEmission.magFilter = LinearFilter;
    neutralEmission.minFilter = LinearFilter;
    neutralEmission.generateMipmaps = false;
    neutralEmission.needsUpdate = true;
  }
  return neutralEmission;
}

function shadowTexture(data: Uint8Array, width: number, height: number): DataArrayTexture {
  const texture = new DataArrayTexture(data, width, height, 8);
  texture.format = RedFormat;
  texture.colorSpace = NoColorSpace;
  texture.flipY = false;
  texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/** Decode a shadow layer set (off this thread where a decoder Worker exists) into one array texture. */
async function loadShadow(
  directory: string,
  size: readonly [number, number],
  layers: readonly string[],
  signal: AbortSignal,
  decoder: ShadowDecoder,
): Promise<DataArrayTexture> {
  const [width, height] = size;
  const data = await decoder.decode(
    layers.map((file) => directory + file),
    width,
    height,
    signal,
  );
  if (signal.aborted) throw new Error('cancelled');
  return shadowTexture(data, width, height);
}

/**
 * One Worker (projectionShadowWorker.ts) that decodes shadow layer sets in arrival order, started at the first set
 * and kept until the owning library is disposed; without Workers (tests, other hosts) or after the Worker failed the
 * sets are decoded on the calling thread, as before.
 */
class ShadowDecoder {
  private worker: Worker | null = null;
  private failed = typeof Worker === 'undefined';
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(data: Uint8Array): void; reject(error: Error): void }>();

  decode(urls: string[], width: number, height: number, signal: AbortSignal): Promise<Uint8Array> {
    const worker = this.start();
    if (!worker) return decodeShadowLayers(urls, width, height, signal);
    const id = this.nextId++;
    const base = typeof location === 'undefined' ? undefined : location.href;
    const absolute = urls.map((url) => (base ? new URL(url, base).href : url));
    return new Promise<Uint8Array>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      worker.postMessage({ id, urls: absolute, width, height } satisfies ShadowDecodeRequest);
    });
  }

  dispose(): void {
    this.failed = true;
    this.worker?.terminate();
    this.worker = null;
    const error = new Error('projection library disposed');
    for (const entry of this.waiting.values()) entry.reject(error);
    this.waiting.clear();
  }

  private start(): Worker | null {
    if (this.worker || this.failed) return this.worker;
    try {
      const worker = new Worker(new URL('./projectionShadowWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (event: MessageEvent<ShadowDecodeReply>) => {
        const reply = event.data;
        const entry = this.waiting.get(reply.id);
        if (!entry) return;
        this.waiting.delete(reply.id);
        if ('data' in reply) entry.resolve(reply.data);
        else entry.reject(new Error(reply.error));
      };
      worker.onerror = (event) => {
        // A Worker that cannot run (script error, policy) fails what it held; later sets decode in place.
        event.preventDefault?.();
        this.failed = true;
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        const error = new Error(event.message || 'projection shadow Worker failed');
        for (const entry of this.waiting.values()) entry.reject(error);
        this.waiting.clear();
      };
      this.worker = worker;
    } catch {
      this.failed = true;
    }
    return this.worker;
  }
}

/** Lazy, shared per-context assets. Failed/absent types settle once and preserve the caller's current material. */
export class VoxelProjectionLibrary {
  private readonly abort = new AbortController();
  private readonly warnings = new Set<string>();
  private readonly pending = new Map<string, Promise<VoxelProjectionAsset | null>>();
  private readonly loaded = new Map<string, VoxelProjectionAsset>();
  private readonly settled = new Set<string>();
  private readonly textures = new Set<Texture>();
  private readonly shadows = new ShadowDecoder();
  private disposed = false;
  private readonly index: Promise<Record<string, string> | null>;

  formats: readonly BlockFormat[] = [];
  /**
   * Called with every texture of a type when its pages are in, before any unit draws them: the owner may put them on
   * the GPU ahead of the first draw, a few per frame (LiveView), instead of all at once in the frame that first
   * shows the type.
   */
  onLoaded: ((textures: readonly Texture[]) => void) | null = null;
  private variants: Record<string, CompressedSource[]> = {};
  private singleChannelPaint = false;

  private atlas(directory: string, file: string, size: readonly number[], red = false): Promise<Texture> {
    const relative = directory.slice(this.base.length + 1) + file;
    return loadAtlas(
      directory + file,
      size,
      this.abort.signal,
      red,
      Object.hasOwn(this.variants, relative) ? this.variants[relative] : undefined,
      this.formats,
    );
  }

  constructor(readonly base: string) {
    this.index = this.json(`${base}/index.json`)
      .then((json) => {
        this.singleChannelPaint = (json as { singleChannelPaint?: unknown })?.singleChannelPaint === true;
        const variants = (json as { compressedTextures?: unknown })?.compressedTextures;
        if (variants && typeof variants === 'object' && !Array.isArray(variants))
          this.variants = variants as Record<string, CompressedSource[]>;
        return parseVoxelProjectionIndex(json);
      })
      .catch((error: unknown) => {
        this.warn('index', error);
        return null;
      });
  }

  private async json(url: string): Promise<unknown> {
    const response = await fetch(url, { signal: this.abort.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  private warn(key: string, error: unknown): void {
    if (this.disposed || this.warnings.has(key)) return;
    this.warnings.add(key);
    console.warn(`[HD] voxel projection ${this.base}/${key}: ${String(error)}; keeping the current look`);
  }

  /**
   * The loaded asset of `type`, drawn with `variant` where its manifest names one ('' and a name the type does not
   * have: the pages as drawn). A type's variants arrive together with it, so a change of variant never waits.
   */
  get(type: string, required: readonly ProjectionPartName[] = ['body'], variant = ''): VoxelProjectionAsset | null {
    if (this.disposed) return null;
    const asset = this.loaded.get(type);
    if (!asset) return null;
    if (required.some((part) => !asset.parts[part])) {
      this.warn(type, 'incomplete part set');
      return null;
    }
    return (variant && asset.variants?.get(variant)) || asset;
  }

  /** Whether the loaded asset of `type` has pages of its own for `variant` (false while it loads). */
  hasVariant(type: string, variant: string): boolean {
    return !!variant && !!this.loaded.get(type)?.variants?.has(variant);
  }

  /** Whether `type` has loaded its base projection asset. */
  hasType(type: string): boolean {
    return !this.disposed && this.loaded.has(type);
  }

  /** Whether `type` was already requested and settled as absent or failed (never true while still loading). */
  settledAbsent(type: string): boolean {
    return this.disposed || (this.settled.has(type) && !this.loaded.has(type));
  }

  /** Resolved baked turret variant (`charge-N` or `turret-N`) for `turretIndex`, or `''` when absent. */
  turretVariant(type: string, turretIndex: number | undefined): string {
    const asset = this.loaded.get(type);
    const declared = asset?.manifest.parts.turret?.variants;
    if (!asset || !declared) return '';
    for (const candidate of turretChargeVariantCandidates(turretIndex)) {
      if (Object.hasOwn(declared, candidate) && asset.variants?.has(candidate)) return candidate;
    }
    return '';
  }

  /** Interim shader emission intensity for `turretIndex`; `0` when a baked turret variant overrides it or absent. */
  turretEmissionLevel(type: string, turretIndex: number | undefined, activeVariant = ''): number {
    const asset = this.loaded.get(type);
    const turret = asset?.parts.turret;
    if (!asset || !turret?.emission) return 0;
    if (
      activeVariant &&
      Object.hasOwn(asset.manifest.parts.turret?.variants ?? {}, activeVariant) &&
      asset.variants?.has(activeVariant)
    )
      return 0;
    return chargeEmissionLevel(turret.spec.emission, turretIndex);
  }

  async loadType(
    type: string,
    required: readonly ProjectionPartName[] = ['body'],
    variant = '',
  ): Promise<VoxelProjectionAsset | null> {
    if (this.disposed) return null;
    let pending = this.pending.get(type);
    if (!pending) {
      pending = this.load(type);
      this.pending.set(type, pending);
    }
    await pending;
    return this.get(type, required, variant);
  }

  private async load(type: string): Promise<VoxelProjectionAsset | null> {
    try {
      const index = await this.index;
      if (!index || this.disposed) return null;
      const file = Object.hasOwn(index, type) ? index[type] : undefined;
      if (!file) {
        this.warn(type, 'type is absent from index');
        return null;
      }
      const manifest = parseVoxelProjectionManifest(await this.json(`${this.base}/${file}`), manifestPartsFor(type));
      if (manifest.type !== type) throw new Error('manifest type mismatch');
      const directory = `${this.base}/${file.slice(0, file.lastIndexOf('/') + 1)}`;
      const names = Object.keys(manifest.parts) as ProjectionPartName[];
      // Wait for every in-flight texture, including failures, before publishing or cleaning up a partial load.
      const requests = names.map((name) => {
        const part = manifest.parts[name]!;
        return {
          name,
          colour: this.atlas(directory, part.colour, part.size),
          paint: this.atlas(directory, part.paint, part.size, this.singleChannelPaint && manifest.house === null),
          shadow: part.shadow
            ? loadShadow(directory, part.size, part.shadow.layers, this.abort.signal, this.shadows)
            : undefined,
          emission: part.emission ? this.atlas(directory, part.emission.mask, part.size, true) : undefined,
        };
      });
      const [results, emissionResults] = await Promise.all([
        Promise.allSettled(requests.flatMap((r) => [r.colour, r.paint, ...(r.shadow ? [r.shadow] : [])])),
        Promise.allSettled(requests.map((r) => r.emission ?? Promise.resolve(undefined))),
      ]);
      const textures = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
      const emissionTextures = emissionResults.map((result) =>
        result.status === 'fulfilled' ? result.value : undefined,
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure || this.disposed) {
        for (const texture of textures) texture.dispose();
        for (const texture of emissionTextures) texture?.dispose();
        if (failure) throw failure.reason;
        return null;
      }
      const parts: VoxelProjectionAsset['parts'] = {};
      let offset = 0;
      requests.forEach((request, index) => {
        const emissionResult = emissionResults[index]!;
        if (emissionResult.status === 'rejected') {
          const mask = manifest.parts[request.name]?.emission?.mask ?? 'emission';
          this.warn(`${type}@${request.name}-emission`, `${mask}: ${String(emissionResult.reason)}`);
        }
        const emission = emissionTextures[index];
        if (emission) this.textures.add(emission);
        parts[request.name] = createVoxelProjectionPart(
          manifest,
          request.name,
          textures[offset++]!,
          textures[offset++]!,
          request.shadow ? (textures[offset++] as DataArrayTexture) : undefined,
          emission,
        );
      });
      for (const texture of textures) this.textures.add(texture);
      for (const part of Object.values(parts)) this.textures.add(part.frameTable);
      const asset: VoxelProjectionAsset = { manifest, parts };
      const variants = await this.loadVariants(type, directory, asset);
      if (this.disposed) return null;
      if (variants.size) asset.variants = variants;
      this.loaded.set(type, asset);
      this.onLoaded?.(projectionTextures(asset));
      return asset;
    } catch (error) {
      this.warn(type, error);
      return null;
    } finally {
      this.settled.add(type);
    }
  }

  /**
   * The variant pages a manifest names, fetched with the type (they are small next to the type's own pages and a
   * unit must be able to change look in the frame its state changes). A variant page that fails to load is reported
   * once and that part keeps its base page in the variant; a variant with no page left is not listed at all.
   */
  private async loadVariants(
    type: string,
    directory: string,
    base: VoxelProjectionAsset,
  ): Promise<Map<string, VoxelProjectionAsset>> {
    const wanted: {
      variant: string;
      name: ProjectionPartName;
      file: string;
      paintFile?: string;
      shadowLayers?: string[];
    }[] = [];
    for (const name of Object.keys(base.parts) as ProjectionPartName[]) {
      const spec = base.manifest.parts[name];
      for (const [variant, file] of Object.entries(spec?.variants ?? {})) {
        wanted.push({
          variant,
          name,
          file,
          paintFile: spec?.variantPaint?.[variant],
          shadowLayers: spec?.variantShadows?.[variant],
        });
      }
    }
    const variants = new Map<string, VoxelProjectionAsset>();
    if (!wanted.length) return variants;
    const results = await Promise.allSettled(
      wanted.map(async ({ name, file, paintFile, shadowLayers }) => {
        const size = base.manifest.parts[name]!.size;
        const settled = await Promise.allSettled([
          this.atlas(directory, file, size),
          paintFile
            ? this.atlas(directory, paintFile, size, this.singleChannelPaint && base.manifest.house === null)
            : Promise.resolve(undefined),
          shadowLayers
            ? loadShadow(directory, size, shadowLayers, this.abort.signal, this.shadows)
            : Promise.resolve(undefined),
        ]);
        const failure = settled.find((item) => item.status === 'rejected');
        if (failure) {
          for (const item of settled) if (item.status === 'fulfilled') item.value?.dispose();
          throw failure.reason;
        }
        return {
          colour: (settled[0] as PromiseFulfilledResult<Texture>).value,
          paint: (settled[1] as PromiseFulfilledResult<Texture | undefined>).value,
          shadow: (settled[2] as PromiseFulfilledResult<DataArrayTexture | undefined>).value,
        };
      }),
    );
    results.forEach((result, i) => {
      const { variant, name, file } = wanted[i]!;
      if (result.status === 'rejected') {
        this.warn(`${type}@${variant}`, `${file}: ${String(result.reason)}`);
        return;
      }
      const { colour, paint, shadow } = result.value;
      if (this.disposed) {
        colour.dispose();
        paint?.dispose();
        shadow?.dispose();
        return;
      }
      this.textures.add(colour);
      if (paint) this.textures.add(paint);
      if (shadow) this.textures.add(shadow);
      let asset = variants.get(variant);
      if (!asset) variants.set(variant, (asset = { manifest: base.manifest, parts: { ...base.parts } }));
      // Same frames: the frame table is the base part's own; baked variants carry their own glow so interim emission is omitted.
      const variantPart: VoxelProjectionPart = {
        ...base.parts[name]!,
        colour,
        ...(paint ? { paint } : {}),
        ...(shadow ? { shadow } : {}),
        emission: undefined,
      };
      prepareProjectionPart(variantPart);
      asset.parts[name] = variantPart;
    });
    return variants;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    this.shadows.dispose();
    for (const texture of this.textures) texture.dispose();
    this.textures.clear();
    this.loaded.clear();
    this.settled.clear();
    this.pending.clear();
  }
}

export function voxelProjectionLibrary(base: string, nodes: AtmosphereNodes): VoxelProjectionLibrary {
  const root = base.replace(/\/$/, '');
  const libraries = voxelProjectionFor(nodes).libraries;
  let library = libraries.get(root);
  if (!library) {
    library = nodes.own(new VoxelProjectionLibrary(root));
    libraries.set(root, library);
  }
  return library;
}

export function projectionParts(roles: readonly { role: 'body' | 'turret' | 'barrel' }[]): ProjectionPartName[] {
  return [...new Set(roles.map(({ role }) => (role === 'body' ? ('body' as const) : ('turret' as const))))];
}
