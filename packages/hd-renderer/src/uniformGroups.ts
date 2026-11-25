import { NodeUpdateType, type Material, type Object3D } from 'three/webgpu';
import { frameGroup, objectGroup, renderGroup, uniformGroup } from 'three/tsl';
import type { ShaderNode } from './tsl';

type GroupKind = 'frame' | 'render';

type GroupableNode = {
  setGroup(group: unknown): unknown;
  updateType?: string | null;
  onObjectUpdate?: (
    callback: (frame: { renderer?: any; camera?: any; scene?: any; object?: any }) => unknown,
  ) => unknown;
};

interface TrackedUniform {
  ref: WeakRef<GroupableNode>;
  kind: GroupKind;
  renderPassCallback?: boolean;
}

let enabled = true;
let layoutEpoch = 0;
const tracked: TrackedUniform[] = [];

/**
 * Non-shared, versioned bind group (`updateType = null`) for per-material `(partAsset, housePalette)` voxel slots.
 * Because `shared === false`, Three's WGSLNodeBuilder supports both `NodeUniformsGroup` and `SlotTextureNode` samplers
 * in the same `@group`, and `Nodes.updateGroup` initializes each `(mesh, material, renderContext)` RenderObject once on
 * its first draw (`undefined !== version`) and skips per-draw UBO/texture/cacheKey work thereafter.
 */
const voxelPartGroup = uniformGroup('part', 0, null);
voxelPartGroup.needsUpdate = true;
let voxelSlotsEnabled = true;
const trackedPartSlots: WeakRef<GroupableNode>[] = [];

function isGroupableSlotNode(value: unknown): value is GroupableNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { isUniformNode?: boolean; setGroup?: unknown };
  return candidate.isUniformNode === true && typeof candidate.setGroup === 'function';
}

function isValueUniformNode(value: unknown): value is GroupableNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { isUniformNode?: boolean; isTextureNode?: boolean; setGroup?: unknown };
  return (
    candidate.isUniformNode === true && candidate.isTextureNode !== true && typeof candidate.setGroup === 'function'
  );
}

function targetGroupFor(kind: GroupKind) {
  if (!enabled) return objectGroup;
  return kind === 'frame' ? frameGroup : renderGroup;
}

function applyTrackedUniform(node: GroupableNode, kind: GroupKind, renderPassCallback = false): void {
  node.setGroup(targetGroupFor(kind));
  if (renderPassCallback) {
    node.updateType = enabled ? NodeUpdateType.RENDER : NodeUpdateType.OBJECT;
  }
}

function sweepAndRegister(entry: TrackedUniform): void {
  if (tracked.length > 0 && tracked.length % 512 === 0) {
    let write = 0;
    for (let i = 0; i < tracked.length; i++) {
      const current = tracked[i]!;
      if (current.ref.deref()) tracked[write++] = current;
    }
    tracked.length = write;
  }
  tracked.push(entry);
}

/** Whether scene/frame-constant and render-pass uniforms use shared `frameGroup` / `renderGroup` UBOs. */
export function uniformGroupsEnabled(): boolean {
  return enabled;
}

/**
 * Enable or disable shared `frameGroup` / `renderGroup` UBO assignment (`?hd-opt-uniformgroups=0` is the kill switch,
 * falling back to Three's default per-object `objectGroup`). Returns true when the setting changed.
 */
export function setUniformGroupsEnabled(next: boolean): boolean {
  const normalized = next !== false;
  if (normalized === enabled) return false;
  enabled = normalized;
  layoutEpoch++;
  let write = 0;
  for (let i = 0; i < tracked.length; i++) {
    const entry = tracked[i]!;
    const node = entry.ref.deref();
    if (!node) continue;
    applyTrackedUniform(node, entry.kind, entry.renderPassCallback);
    tracked[write++] = entry;
  }
  tracked.length = write;
  frameGroup.needsUpdate = true;
  renderGroup.needsUpdate = true;
  return true;
}

/** Place a value `UniformNode` in `frameGroup` (shared per-frame UBO; never pass a `TextureNode`). */
export function inFrameGroup<T extends ShaderNode>(node: T): T {
  if (!isValueUniformNode(node)) return node;
  const target: GroupableNode = node;
  applyTrackedUniform(target, 'frame');
  sweepAndRegister({ ref: new WeakRef(target), kind: 'frame' });
  return node;
}

/** Place a value `UniformNode` in `renderGroup` (shared per-pass UBO; never pass a `TextureNode`). */
export function inRenderGroup<T extends ShaderNode>(node: T): T {
  if (!isValueUniformNode(node)) return node;
  const target: GroupableNode = node;
  applyTrackedUniform(target, 'render');
  sweepAndRegister({ ref: new WeakRef(target), kind: 'render' });
  return node;
}

/**
 * Place a pass-scoped callback uniform (whose value depends only on `renderer` / `camera` / render target, never on the
 * individual `object`) in `renderGroup` with `NodeUpdateType.RENDER` when enabled, or `objectGroup` with
 * `NodeUpdateType.OBJECT` when the kill switch is active.
 */
export function inRenderPassUniform<T extends ShaderNode>(
  node: T,
  callback: (frame: { renderer?: any; camera?: any; scene?: any; object?: any }) => unknown,
): T {
  (node as unknown as GroupableNode).onObjectUpdate?.(callback);
  if (!isValueUniformNode(node)) return node;
  const target: GroupableNode = node;
  applyTrackedUniform(target, 'render', true);
  sweepAndRegister({ ref: new WeakRef(target), kind: 'render', renderPassCallback: true });
  return node;
}

/** Assign every own non-texture `UniformNode` field of `record` to `frameGroup`. */
export function groupFrameUniforms<T extends object>(record: T): T {
  for (const value of Object.values(record)) {
    if (isValueUniformNode(value)) inFrameGroup(value);
  }
  return record;
}

/**
 * Bump `frameGroup.version` so synchronous callers (`HdRenderer.renderPipeline`, `warm`, `benchmark`, still A/B gates
 * and unit tests that render multiple times without advancing Three's internal animation-loop frame counter) refresh
 * shared frame UBOs once per frame/pass instead of reading stale values.
 */
export function markFrameUniformsDirty(): void {
  if (enabled) frameGroup.needsUpdate = true;
}

/** Bump material versions across `roots` so runtime A/B toggles rebuild node graphs with the active group layout. */
export function invalidateMaterialCache(roots: readonly Object3D[]): void {
  const seen = new Set<Material>();
  for (const root of roots) {
    root.traverse((object) => {
      const material = (object as { material?: Material | Material[] }).material;
      if (!material) return;
      for (const one of Array.isArray(material) ? material : [material]) {
        if (seen.has(one)) continue;
        seen.add(one);
        one.needsUpdate = true;
      }
    });
  }
}

/** Whether voxel `(partAsset, housePalette)` slot uniforms and textures use the cached `part` bind group. */
export function voxelSlotCachingEnabled(): boolean {
  return voxelSlotsEnabled;
}

/**
 * Enable or disable cached per-`(partAsset, housePalette)` voxel slot bind groups (`?hd-opt-voxslots=0` is the kill
 * switch, returning voxel slot uniforms and textures to per-draw `objectGroup`). Returns true when the setting changed.
 */
export function setVoxelSlotCachingEnabled(next: boolean): boolean {
  const normalized = next !== false;
  if (normalized === voxelSlotsEnabled) return false;
  voxelSlotsEnabled = normalized;
  layoutEpoch++;
  const target = voxelSlotsEnabled ? voxelPartGroup : objectGroup;
  let write = 0;
  for (let i = 0; i < trackedPartSlots.length; i++) {
    const ref = trackedPartSlots[i]!;
    const node = ref.deref();
    if (!node) continue;
    node.setGroup(target);
    trackedPartSlots[write++] = ref;
  }
  trackedPartSlots.length = write;
  if (voxelSlotsEnabled) voxelPartGroup.needsUpdate = true;
  return true;
}

/** Place a voxel slot `UniformNode` or `SlotTextureNode` in `voxelPartGroup` when voxel slot caching is enabled. */
export function inVoxelPartGroup<T extends ShaderNode>(node: T): T {
  if (!isGroupableSlotNode(node)) return node;
  const target: GroupableNode = node;
  target.setGroup(voxelSlotsEnabled ? voxelPartGroup : objectGroup);
  if (trackedPartSlots.length > 0 && trackedPartSlots.length % 256 === 0) {
    let write = 0;
    for (let i = 0; i < trackedPartSlots.length; i++) {
      const ref = trackedPartSlots[i]!;
      if (ref.deref()) trackedPartSlots[write++] = ref;
    }
    trackedPartSlots.length = write;
  }
  trackedPartSlots.push(new WeakRef(target));
  return node;
}

/** Place every own `UniformNode` and `SlotTextureNode` of `record` in `voxelPartGroup`. */
export function groupVoxelPartInputs<T extends object>(record: T): T {
  for (const value of Object.values(record)) {
    if (isGroupableSlotNode(value)) inVoxelPartGroup(value);
  }
  return record;
}

/** Bump `voxelPartGroup.version` when a mesh swaps slot materials in place while sharing the same RenderObject. */
export function bumpVoxelPartGroup(): void {
  if (voxelSlotsEnabled) voxelPartGroup.needsUpdate = true;
}

/** Monotonic counter incremented whenever `uniformGroups` or `voxelSlotCaching` is toggled. */
export function bindingLayoutEpoch(): number {
  return layoutEpoch;
}

/**
 * Salt Three's `Nodes.getForRenderCacheKey` with `layoutEpoch` once runtime A/B switches (`setUniformGroups`,
 * `setVoxelSlotCaching`) change, so live multi-mesh scenes rebuild `NodeBuilderState` under the new `@group` layout
 * instead of hitting `nodeBuilderCache` entries still referenced by sibling meshes.
 */
export function installBindingLayoutCacheKey(renderer: unknown): (() => void) | null {
  const nodes = (renderer as { _nodes?: { getForRenderCacheKey?: (ro: unknown) => unknown } | null } | null)?._nodes;
  if (!nodes || typeof nodes.getForRenderCacheKey !== 'function') return null;
  const original = nodes.getForRenderCacheKey;
  nodes.getForRenderCacheKey = function (this: unknown, renderObject: unknown): unknown {
    const key = original.call(this, renderObject);
    return layoutEpoch === 0 || typeof key !== 'number' ? key : (key ^ Math.imul(layoutEpoch, 0x9e3779b1)) | 0;
  };
  return () => {
    nodes.getForRenderCacheKey = original;
  };
}
