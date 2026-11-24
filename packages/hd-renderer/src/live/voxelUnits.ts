import { supportedBlockFormats } from '../compressedTexture';
import { Mesh, type BufferGeometry, type EventDispatcher, type Group, type Object3D, type Vector3 } from 'three/webgpu';
import type { VoxelModel } from '../../../ra2-assets/src/manifest';
import { localLightLift } from '../atmosphere';
import type { HdRenderer } from '../HdRenderer';
import type { ObjectTint } from '../objectTint';
import type { Ra2Cache } from '../ra2/cache';
import {
  buildVoxelGeometry,
  createVoxelMaterial,
  instantiateVoxel,
  isDepthPrepassTwin,
  projectVoxelMaterials,
  updateVoxelNativeDepth,
  VoxelUnit as VoxelRoot,
  voxelShapeFor,
  type VoxelGeometry,
} from '../ra2/voxels';
import type { HdWorld } from '../ra2/world';
import { NOT_CAPTURED_CODE } from '../objectDepth';
import { LEVEL_HEIGHT } from '../world';
import { smoothVoxelOptions, type SmoothVoxelOptions } from '../ra2/voxelSmooth';
import {
  buildSmoothVoxelGeometry,
  buildStandInVoxelParts,
  ensureSmoothVoxelGeometry,
  hasSmoothVoxelGeometry,
  prepareSmoothVoxelGeometry,
  smoothVoxelPartGeometries,
} from '../ra2/voxelSmoothGeometry';
import { voxelPbrMaterialFor } from '../ra2/voxelPbr';
import { createSmoothVoxelPool, type SmoothSectionBuilder } from '../ra2/voxelSmoothPool';
import {
  projectionParts,
  voxelProjectionLibrary,
  type VoxelProjectionAsset,
  type VoxelProjectionLibrary,
} from '../ra2/voxelProjection';
import { setShadowContact } from '../ra2/voxelShadow';
import { attachedVoxelDepthBias, type VoxelCardTies } from '../ra2/voxelNativeDepth';
import { selectedVoxelTurretIndex } from '../ra2/voxelTurrets';
import { projectionSmoothVoxelOptions } from '../ra2/voxelProjectionMath';

export interface VoxelUnitsOptions {
  voxelLook?: 'engine' | 'remaster';
  smoothVoxel?: Partial<SmoothVoxelOptions>;
  voxelProjection?: string;
  /**
   * Where the remaster look's smooth meshes are built. Default: a pool of Workers when the host has Workers, else
   * (and with null) on the calling thread at the first instance of a model.
   */
  smoothBuilder?: (SmoothSectionBuilder & { dispose?(): void }) | null;
}

const LEPTONS_PER_CELL = 256;
const LEPTONS_PER_LEVEL = 104;

/** A placed voxel unit: the body root and, for Turret=yes types, the group the turret (and barrel) yaw in. */
export interface VoxelUnit {
  root: Group;
  turret?: Group;
}

/**
 * What draws a model while its smooth mesh is being built: the stand-in geometries (one per part, shared by every
 * house palette) and the roots of the placed units that show them (callers keep
 * their own record of a unit around the same root, so the root is what identifies it).
 */
interface StandIn {
  geometries: BufferGeometry[];
  units: Set<Group>;
}

/** Engine pose of a unit: lepton coordinates and a facing in radians (0 = north, clockwise). */
export interface VoxelPose {
  x: number;
  y: number;
  z: number;
  facing: number;
}

/**
 * Voxel vehicles and aircraft of the live view: geometry is shared across house palettes; each palette gets its own
 * LUT material. Places the models from engine poses. LiveView keeps
 * the bookkeeping (which object uses which unit); everything about how a voxel unit looks lives here.
 */
export class VoxelUnits {
  private readonly material: ReturnType<typeof createVoxelMaterial>;
  private readonly geometries = new Map<string, VoxelGeometry[]>();
  /** Caller keys point to the active option-keyed set; late page loads migrate that set in place. */
  private readonly geometryKeys = new Map<string, string>();
  private readonly smoothSets = new Map<
    VoxelModel,
    Map<VoxelGeometry[], { cacheKey: string; units: Set<VoxelUnit> }>
  >();
  private readonly voxelLook: 'engine' | 'remaster';
  private readonly smoothVoxel: Readonly<SmoothVoxelOptions>;
  private readonly projections?: VoxelProjectionLibrary;
  /** Instances waiting for one asynchronous type load; cleared once, never visited by pose()/the frame loop. */
  private readonly pending = new Map<VoxelGeometry[], Set<VoxelUnit>>();
  /** Builds the remaster look's meshes off this thread; null: built in place by the first instance. */
  private readonly smoothBuilder: (SmoothSectionBuilder & { dispose?(): void }) | null;
  /** Models whose mesh is being built by `smoothBuilder`. */
  private readonly meshing = new Map<VoxelModel, Set<string>>();
  /** Models drawn with a stand-in mesh until `smoothBuilder` answers (see build). */
  private readonly standIns = new Map<VoxelModel, StandIn>();
  /** The stand-in a geometry set was made from, while it is one. */
  private readonly standInOf = new Map<VoxelGeometry[], StandIn>();
  private disposed = false;
  /** Changes when a mesh or a redraw projection asked for earlier has arrived: what waited for it can draw now. */
  revision = 0;

  constructor(
    readonly hd: HdRenderer,
    readonly world: HdWorld,
    private readonly cache: Ra2Cache,
    readonly libraryBase?: string,
    options: VoxelUnitsOptions = {},
  ) {
    this.voxelLook = options.voxelLook ?? world.voxelLook ?? hd.settings.voxelLook;
    this.smoothVoxel = smoothVoxelOptions({ ...world.smoothVoxel, ...options.smoothVoxel });
    const projectionBase = options.voxelProjection ?? world.voxelProjection;
    this.projections = projectionBase ? voxelProjectionLibrary(projectionBase, hd.nodes) : world.projections;
    if (this.projections) this.projections.formats = supportedBlockFormats(hd.renderer?.backend);
    if (this.voxelLook === 'remaster') hd.settings.voxelLook = 'remaster';
    this.material = createVoxelMaterial(hd.nodes);
    this.smoothBuilder =
      this.voxelLook !== 'remaster'
        ? null
        : options.smoothBuilder !== undefined
          ? options.smoothBuilder
          : createSmoothVoxelPool();
  }

  /**
   * Where a redraw's textures go once its pages are in, before a unit draws them (VoxelProjectionLibrary.onLoaded);
   * null detaches. The owning view uploads them a few per frame.
   */
  setProjectionTextureSink(sink: VoxelProjectionLibrary['onLoaded']): void {
    if (this.projections) this.projections.onLoaded = sink;
  }

  /** Meshes being built and redraw projections being fetched: art that was asked for and is not on screen yet. */
  get loading(): number {
    return this.meshing.size + this.pending.size;
  }

  /** A pending off-screen/prepared model must not hold the start camera behind the original picture. */
  pendingRoot(root: Object3D): boolean {
    for (const waiting of this.pending.values()) for (const unit of waiting) if (unit.root === root) return true;
    for (const standIn of this.standIns.values()) if (standIn.units.has(root as Group)) return true;
    return false;
  }

  /** Successful section requests served by persistent storage or freshly built, for startup diagnostics. */
  get cacheHits(): number {
    return this.smoothBuilder?.cacheHits ?? 0;
  }
  get meshBuilds(): number {
    return this.smoothBuilder?.meshBuilds ?? 0;
  }

  /** Placed units still drawn with a stand-in mesh (diagnostics: a healthy match counts down to 0 within seconds). */
  get standInUnits(): number {
    let count = 0;
    for (const standIn of this.standIns.values()) count += standIn.units.size;
    return count;
  }

  /** Whether `unit` is still drawn with the stand-in mesh of its model (see build). */
  isStandIn(unit: VoxelUnit): boolean {
    for (const standIn of this.standIns.values()) if (standIn.units.has(unit.root)) return true;
    return false;
  }

  private projectedSubset<T extends { role: 'body' | 'turret' | 'barrel' }>(
    parts: T[],
    model: VoxelModel,
    asset: VoxelProjectionAsset | null | undefined,
    variant = '',
  ): T[] {
    if (!selectedVoxelTurretIndex(model)) return parts;
    const turretSpec = asset?.manifest.parts.turret;
    const keepTurret =
      !!turretSpec &&
      ((!!variant && Object.hasOwn(turretSpec.variants ?? {}, variant) && !!asset?.variants?.has(variant)) ||
        turretSpec.emission?.driver === 'charge-turret-index');
    return keepTurret ? parts : parts.filter((part) => part.role === 'body');
  }

  private smoothingFor(model: VoxelModel, variant = ''): Readonly<SmoothVoxelOptions> {
    const baseAsset = this.projections?.get(model.id, ['body'], variant) ?? null;
    const projected = this.projectedSubset(model.parts, model, baseAsset, variant);
    const asset = projected.length ? this.projections?.get(model.id, projectionParts(projected), variant) : null;
    return projectionSmoothVoxelOptions(this.smoothVoxel, asset?.manifest);
  }

  /**
   * Whether the model's final mesh exists, so that build() makes an instance of the final look. The remaster look's
   * smooth mesh costs 0.02 to 3.3 s of CPU per model (measured over the 94 library models; 3 s for the vehicles of
   * one skirmish start, once the longest freeze of a match's first seconds), so it is built by Workers: the first
   * call for a model starts that and answers false; `revision` changes when the mesh is there. That can take
   * seconds (measured: 7.2 s for a War Miner on a loaded machine, with the Workers started anew), so nothing that is
   * on screen may wait for it: build() draws a stand-in meanwhile. Callers ask this to hold back what nobody sees
   * yet (a view out of sight, the alternate image of a unit that still shows its usual one). Without Workers the
   * mesh is built by the first instance as before, and this is always true.
   */
  geometryReady(model: VoxelModel): boolean {
    const builder = this.smoothBuilder;
    const options = this.smoothingFor(model);
    if (!builder || this.voxelLook !== 'remaster' || hasSmoothVoxelGeometry(model, options)) return true;
    const key = JSON.stringify(options);
    let pending = this.meshing.get(model);
    if (!pending) this.meshing.set(model, (pending = new Set()));
    if (pending.has(key)) return false;
    pending.add(key);
    prepareSmoothVoxelGeometry(model, options, builder)
      .catch((error) => {
        if (this.disposed) return;
        // The Worker could not build it: build in place once rather than keeping the stand-in for good.
        console.warn(`[HD] smooth voxel mesh of ${model.id} built on the main thread`, error);
        ensureSmoothVoxelGeometry(model, options);
      })
      .finally(() => {
        pending.delete(key);
        if (!pending.size) this.meshing.delete(model);
        // A default build may finish after the page override: it must never restore the old mesh.
        if (!this.disposed && key === JSON.stringify(this.smoothingFor(model))) this.adoptSmooth(model, options);
        this.revision++;
      });
    return false;
  }

  /** A late page set replaces the type's mesh on both build paths, keeping existing units. */
  private refreshSmooth(model: VoxelModel): void {
    if (this.voxelLook !== 'remaster' || this.disposed) return;
    const options = this.smoothingFor(model);
    for (const [parts, { cacheKey }] of this.smoothSets.get(model) ?? []) {
      const key = JSON.stringify([model.id, cacheKey, options]);
      const previous = this.geometryKeys.get(cacheKey);
      if (previous !== undefined) this.geometries.delete(previous);
      this.geometries.set(key, parts);
      this.geometryKeys.set(cacheKey, key);
    }
    if (!this.geometryReady(model)) return;
    ensureSmoothVoxelGeometry(model, options);
    this.adoptSmooth(model, options);
  }

  /** Adopt the effective mesh in place, including palette and variant sets. */
  private adoptSmooth(model: VoxelModel, options: Readonly<SmoothVoxelOptions>): void {
    const smooth = smoothVoxelPartGeometries(model, options);
    if (!smooth) return;
    for (const [parts, { units }] of this.smoothSets.get(model) ?? []) {
      const source = parts;
      const swap = new Map(source.map((part, index) => [part.geometry, smooth[index]!]));
      for (let i = 0; i < source.length; i++) source[i]!.geometry = smooth[i]!;
      this.standInOf.delete(parts);
      for (const { root } of units) {
        if (!(root instanceof VoxelRoot) || !root.replaceGeometry(swap)) continue;
        // Resting units may receive no new pose: update the native card from the new bounds now.
        const { anchor, bonus, enabled } = root.nativeDepth;
        updateVoxelNativeDepth(root, anchor, bonus, enabled !== 0);
      }
    }
    const standIn = this.standIns.get(model);
    if (standIn) {
      this.standIns.delete(model);
      for (const geometry of standIn.geometries) geometry.dispose();
    }
  }

  /** Geometry set of a model whose smooth mesh is still being built: its stand-in parts with the look's material. */
  private standInParts(model: VoxelModel, palette: Uint8Array): VoxelGeometry[] {
    let standIn = this.standIns.get(model);
    if (!standIn) {
      const built = buildStandInVoxelParts(model, voxelShapeFor(this.hd.nodes));
      standIn = { geometries: built.map((part) => part.geometry), units: new Set() };
      this.standIns.set(model, standIn);
    }
    const material = voxelPbrMaterialFor(palette, this.hd.nodes);
    const turretOffset = (model.turretOffset ?? 0) / LEPTONS_PER_CELL;
    const parts = model.parts.map((part, index) => ({
      role: part.role,
      geometry: standIn.geometries[index]!,
      turretOffset,
      material,
    }));
    this.standInOf.set(parts, standIn);
    return parts;
  }

  /**
   * The shared geometry set of `model` for palette row `paletteKey`, built once per `cacheKey`; its redraw projection
   * (when the look has one) is requested here and repaints every waiting instance when it arrives. `variant` names
   * the redraw's page variant the set is painted with (VoxelProjectionLibrary.get); callers put it in `cacheKey`.
   */
  private partsFor(model: VoxelModel, paletteKey: string, cacheKey: string, variant = ''): VoxelGeometry[] {
    const options = this.smoothingFor(model, variant);
    const key = JSON.stringify([model.id, cacheKey, options]);
    let parts = this.geometries.get(this.geometryKeys.get(cacheKey) ?? key);
    if (parts) return parts;
    const palette = this.cache.paletteRgb.get(paletteKey)!;
    parts =
      this.voxelLook !== 'remaster'
        ? buildVoxelGeometry(model, palette, this.hd.nodes)
        : this.geometryReady(model)
          ? buildSmoothVoxelGeometry(model, palette, this.hd.nodes, options)
          : this.standInParts(model, palette);
    this.geometries.set(key, parts);
    this.geometryKeys.set(cacheKey, key);
    if (this.voxelLook === 'remaster') {
      let sets = this.smoothSets.get(model);
      if (!sets) this.smoothSets.set(model, (sets = new Map()));
      sets.set(parts, { cacheKey, units: new Set() });
    }
    const projection = this.projections;
    if (!projection) return parts;
    // Alternate native turrets (e.g. FV passenger weapons) have different silhouettes: retain the HD hull, unless
    // the manifest explicitly supplies a charge-turret variant or emission driver for that turret.
    const preloaded = projection.get(model.id, ['body'], variant);
    const initialProjected = this.projectedSubset(parts, model, preloaded, variant);
    if (!initialProjected.length) return parts;
    const required = projectionParts(initialProjected);
    if (projectVoxelMaterials(initialProjected, palette, projection.get(model.id, required, variant), this.hd.nodes))
      return parts;
    const waiting = new Set<VoxelUnit>();
    const target = parts;
    this.pending.set(target, waiting);
    void projection.loadType(model.id, required, variant).then((loaded) => {
      const projected = this.projectedSubset(target, model, loaded, variant);
      const asset = loaded && projected.length ? projection.get(model.id, projectionParts(projected), variant) : null;
      if (asset?.manifest.smooth) this.refreshSmooth(model);
      if (!this.disposed && projectVoxelMaterials(projected, palette, asset, this.hd.nodes)) {
        const materials = new Map(target.map((part) => [part.geometry, part.material!]));
        for (const unit of waiting) {
          unit.root.traverse((mesh) => {
            // Shadow twins share geometry but own their shadow material and must never be repainted.
            if (mesh instanceof Mesh && mesh.userData.painterDepth && !isDepthPrepassTwin(mesh)) {
              const material = materials.get(mesh.geometry);
              if (material) mesh.material = material;
            }
          });
          const pendingCharge = unit.root.userData.voxelTurretCharge as
            { type: string; turretIndex?: number; variant?: string } | undefined;
          if (pendingCharge)
            this.setTurretCharge(unit, pendingCharge.type, pendingCharge.turretIndex, pendingCharge.variant);
          // A resting unit may receive no new pose after this callback. Preserve its active color/depth
          // pass immediately instead of showing the new physical source until a later publication.
          if (unit.root instanceof VoxelRoot) {
            const { anchor, bonus, enabled } = unit.root.nativeDepth;
            updateVoxelNativeDepth(unit, anchor, bonus, enabled !== 0);
          }
        }
      }
      waiting.clear();
      this.pending.delete(target);
      this.revision++;
    });
    return parts;
  }

  /** Whether a geometry set (and its materials) already exists for `cacheKey`: an instance of it builds no shader. */
  built(cacheKey: string): boolean {
    return this.geometryKeys.has(cacheKey);
  }

  /**
   * Build the shared geometry and request its projection ahead of the first instance. True once a new instance
   * would draw its final look at once (the mesh is built; the projection has arrived, is absent or failed); callers
   * that swap one model for another on the same object keep the old one on screen until then.
   */
  prepare(model: VoxelModel, paletteKey: string, cacheKey: string, variant = ''): boolean {
    if (!this.geometryReady(model)) return false;
    return !this.pending.has(this.partsFor(model, paletteKey, cacheKey, variant));
  }

  /**
   * Whether the model's redraw has pages of its own for `variant`. False while the redraw loads and for a model
   * without that variant: such a unit is drawn (and keyed) as the base look, so it is never rebuilt for a variant
   * that would look the same.
   */
  hasVariant(model: VoxelModel, variant: string): boolean {
    return !!variant && !!this.projections?.hasVariant(model.id, variant);
  }

  /** Whether a loaded projection manifest for `type` provides `variant`. */
  hasVariantByType(type: string, variant: string): boolean {
    return !!variant && !!this.projections?.hasVariant(type, variant);
  }

  /** Whether `type` has a loaded projection asset in the active projection library. */
  hasProjection(type: string): boolean {
    return !!this.projections?.hasType(type);
  }

  /** Whether projections are enabled and `type` has not yet settled as absent/failed. */
  hasProjectionCandidate(type: string): boolean {
    return !!this.projections && !this.projections.settledAbsent(type);
  }

  /** Resolved baked turret variant (`charge-N` or `turret-N`) for `turretIndex` on `type`, or `''`. */
  turretVariant(type: string, turretIndex: number | undefined): string {
    return this.projections?.turretVariant(type, turretIndex) ?? '';
  }

  /** Update a unit's interim charge-turret emission boost (`0` when baked variant overrides or absent). */
  setTurretCharge(unit: VoxelUnit, type: string, turretIndex: number | undefined, activeVariant = ''): void {
    unit.root.userData.voxelTurretCharge = { type, turretIndex, variant: activeVariant };
    const boost = this.projections?.turretEmissionLevel(type, turretIndex, activeVariant) ?? 0;
    if (unit.root instanceof VoxelRoot) unit.root.setTurretEmissionBoost(boost);
  }

  /**
   * A new instance of `model` drawn with palette row `paletteKey` (already resolved with paletteFor, so house-remapped
   * when the owner is known). `cacheKey` identifies the geometry set to share, e.g. `${type}@${paletteKey}`.
   *
   * Never waits and never builds a smooth mesh on this thread while Workers do that: until the model's own mesh is
   * there the instance is made from its stand-in (the plain exposed-face mesh, milliseconds to build), with the
   * materials the smooth mesh gets, and changes to the smooth mesh in place when it arrives (adoptSmooth). A unit
   * the game shows is therefore on screen from its first frame, where it belongs.
   */
  build(model: VoxelModel, paletteKey: string, cacheKey: string, variant = ''): VoxelUnit {
    const parts = this.partsFor(model, paletteKey, cacheKey, variant);
    const unit = instantiateVoxel(parts, this.material, this.hd.nodes);
    this.pending.get(parts)?.add(unit);
    this.smoothSets.get(model)?.get(parts)?.units.add(unit);
    this.standInOf.get(parts)?.units.add(unit.root);
    return unit;
  }

  /**
   * Place a unit at an engine pose. Engine facing 0 = north (world -z), clockwise; the model's nose is local +x. The
   * turret yaws relative to the body (`turretFacing` in radians like `facing`; null = aligned with the body).
   */
  pose(unit: VoxelUnit, pose: VoxelPose, turretFacing: number | null, up?: Vector3 | null): void {
    unit.root.position.set(
      pose.x / LEPTONS_PER_CELL,
      (pose.z / LEPTONS_PER_LEVEL) * LEVEL_HEIGHT,
      pose.y / LEPTONS_PER_CELL,
    );
    unit.root.rotation.y = Math.PI / 2 - pose.facing;
    if (unit.turret) unit.turret.rotation.y = pose.facing - (turretFacing ?? pose.facing);
    // `up` (world axes) is the game's own body tilt; without it the root follows the registered ground.
    if (unit.root instanceof VoxelRoot) unit.root.setSurfaceUp(up ?? null);
  }

  /**
   * A unit standing on terrain or a bridge deck casts the engine's contact shadow at its own origin (see
   * voxelShadow.ts setShadowContact); `normal` is the plane of a tilted body, absent = the ground's own. `bottomFace`
   * lays the footprint on the bottom face of the body's bounds (vehicles).
   */
  setGroundContact(
    unit: VoxelUnit,
    grounded: boolean,
    normal?: Vector3,
    bottomFace = false,
    footprintOnly = false,
  ): void {
    setShadowContact(unit.root, grounded, normal, bottomFace, footprintOnly);
  }

  /**
   * A building's voxel turret takes the scene's look like the building's sprite body, not the vehicles' own gains
   * and finish (vpl.ts meshVehicleLook).
   */
  setBuildingPart(unit: VoxelUnit): void {
    if (unit.root instanceof VoxelRoot) unit.root.setBuildingPart(true);
  }

  /**
   * The unit's origin is `height` world units above the ground below it (0 standing on terrain or a bridge deck): it
   * then takes localLightLift(height) of the ground-level light field, as sprite pixels do above their ground line.
   */
  setLocalLightHeight(unit: VoxelUnit, height: number): void {
    if (unit.root instanceof VoxelRoot) unit.root.setLocalLightShare(localLightLift(height));
  }

  /** Painter bias remains additive to either physical flight depth or the native ground card. */
  setPainterBias(unit: VoxelUnit, bias: number): void {
    if (unit.root instanceof VoxelRoot) unit.root.setPainterBias(bias);
  }

  /** Native chrono blending changes body/turret/barrel alpha, never the separately rendered ground shadows. */
  /** The unit's picture tint (objectTint.ts); undefined draws it unchanged. */
  setTint(unit: VoxelUnit, tint: ObjectTint | undefined): void {
    if (unit.root instanceof VoxelRoot) unit.root.setTint(tint);
  }

  setOpacity(unit: VoxelUnit, opacity: number): void {
    if (unit.root instanceof VoxelRoot) unit.root.setOpacity(opacity);
  }

  /**
   * Call after pose/turret updates; anchor is the world-space ground draw point, including bridge elevation. `ties`
   * resolves near-ties with the map's depth-writing cards for this unit as a whole.
   */
  setNativeDepth(unit: VoxelUnit, anchor: Vector3, bonus = 0, enabled = true, ties?: VoxelCardTies | null): void {
    updateVoxelNativeDepth(unit, anchor, bonus, enabled, ties);
  }

  /** Whole-object capture membership belongs only to original part meshes, including articulated barrels. */
  setCaptureCode(unit: VoxelUnit, code: number): void {
    if (unit.root instanceof VoxelRoot)
      for (const mesh of unit.root.partMeshes) this.hd.terrainDepth.setCaptured(mesh, code !== NOT_CAPTURED_CODE, code);
  }

  captureRadius(unit: VoxelUnit): number {
    return unit.root instanceof VoxelRoot ? unit.root.captureRadius : 0;
  }

  /** Camera-space nearness an upright card attached to `unit` needs so `unit`'s own 3D parts never occlude it. */
  attachedCardDepthBias(
    unit: VoxelUnit,
    cardAnchor: Vector3,
    cardTopRow: number,
    cardBottomRow: number,
    cardPainterBias = 0,
  ): number {
    if (!(unit.root instanceof VoxelRoot)) return 0;
    return attachedVoxelDepthBias(
      cardAnchor,
      cardTopRow,
      cardBottomRow,
      unit.root.partMeshes,
      unit.root.nativeDepth,
      unit.root.depthBias,
      cardPainterBias,
    );
  }

  /** Stop the mesh Workers; the view that owns this calls it once, after its last unit is gone. */
  disposeAll(): void {
    this.disposed = true;
    this.smoothBuilder?.dispose?.();
    this.meshing.clear();
    this.smoothSets.clear();
    this.geometryKeys.clear();
    this.geometries.clear();
    // Stand-ins belong to this instance alone (the smooth geometries they wait for follow their model).
    for (const standIn of this.standIns.values()) for (const geometry of standIn.geometries) geometry.dispose();
    this.standIns.clear();
    this.standInOf.clear();
  }

  /** Take a unit out of the scene (geometry stays cached for the next instance of its type). */
  dispose(unit: VoxelUnit): void {
    this.setCaptureCode(unit, NOT_CAPTURED_CODE);
    // Match by root: build() registered its own instance, while callers (LiveView's Visual) pass a copy that only
    // shares the root and turret. Deleting by identity left every unit ever built, with its meshes and shadow twins,
    // in these sets for the rest of the session (2026-11-20 crash1 report).
    const root = unit.root;
    for (const waiting of this.pending.values())
      for (const entry of waiting) if (entry.root === root) waiting.delete(entry);
    for (const sets of this.smoothSets.values())
      for (const record of sets.values())
        for (const entry of record.units) if (entry.root === root) record.units.delete(entry);
    for (const standIn of this.standIns.values()) standIn.units.delete(unit.root);
    if (unit.root instanceof VoxelRoot) unit.root.disposeOpacityMaterials();
    unit.root.removeFromParent();
    releaseRenderObjects(unit.root);
  }
}

/**
 * three's WebGPU renderer keeps one RenderObject per drawn (object, material, pass) and frees it only on a 'dispose'
 * event from that object, its material or its geometry. A voxel unit's geometries and materials are shared and cached
 * for the next unit of its type, so removing a unit from the scene alone left its RenderObjects, and through them its
 * body, turret and every shadow/water/contact twin, reachable for the rest of the session: about 2.3 MB/min of page
 * heap and 800 detached VoxelShadowMesh per two minutes in an 8-player match (2026-11-20 crash1 report). The object's
 * own event releases just those RenderObjects; shared geometry and materials stay cached.
 */
export function releaseRenderObjects(root: Object3D): void {
  root.traverse((object) =>
    (object as unknown as EventDispatcher<{ dispose: object }>).dispatchEvent({ type: 'dispose' }),
  );
}
