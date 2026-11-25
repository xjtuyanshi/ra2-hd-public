/**
 * Keep the shader builds and render pipelines of a material graph after its last object is gone.
 *
 * three r186 caches one node-builder state (the TSL graph built into WGSL, its bindings layout) per render-object
 * cache key and one render pipeline (with its two shader programs) per pipeline key, both reference counted by the
 * render objects that use them, and frees each the moment its count reaches 0. A match frees them all the time: the
 * last unit of a type dies, the last translucent body finishes fading, a wreck's pieces land. When the same graph is
 * drawn again a moment later, the frame that draws it builds the graph again on the page's thread (7 to 14 ms per
 * build, measured in the staged 600-unit battle, perfopt2 2026-11-24: 76 builds in 30 s, in 24 of the 50 slowest
 * frames) and asks the GPU for its pipeline again (compiled off the frame, so the object is missing meanwhile).
 *
 * This holds one extra reference on a state or pipeline whose count is about to reach 0, for the `capacity` most
 * recently released of each; the oldest beyond that is released exactly as three would have released it. A later
 * render object with the same key then finds it in three's own caches. Nothing that is drawn changes: the same key
 * selects the same build, as it does for two objects drawn at once.
 */

interface NodeBuilderStateLike {
  usedTimes: number;
}

interface ProgramLike {
  usedTimes: number;
  stage?: string;
  code?: unknown;
}

interface PipelineLike {
  usedTimes: number;
  cacheKey?: unknown;
  isComputePipeline?: boolean;
  vertexProgram?: ProgramLike;
  fragmentProgram?: ProgramLike;
  computeProgram?: ProgramLike;
}

/** The renderer internals used (three r186); every member is checked, so another version installs nothing. */
interface RetentionInternals {
  _nodes?: {
    delete?: (object: unknown) => unknown;
    get?: (object: unknown) => { nodeBuilderState?: NodeBuilderStateLike } | undefined;
    getForRenderCacheKey?: (renderObject: unknown) => unknown;
    nodeBuilderCache?: Map<unknown, NodeBuilderStateLike>;
  } | null;
  _pipelines?: {
    delete?: (object: unknown) => unknown;
    caches?: Map<unknown, PipelineLike>;
    programs?: Record<string, Map<unknown, unknown> | undefined>;
    get?: (object: unknown) => { pipeline?: PipelineLike } | undefined;
    _releasePipeline?: (pipeline: PipelineLike) => void;
    _releaseProgram?: (program: ProgramLike) => void;
  } | null;
}

export interface BuildRetention {
  /** Off: releases what it holds and lets three free builds at once again (the kill switch). */
  enabled: boolean;
  /** States and pipelines currently held only by this. */
  readonly retainedStates: number;
  readonly retainedPipelines: number;
  /** Give the renderer its own methods back, releasing what is held. */
  restore(): void;
}

/** Enough for every unit, wreck and effect material of a match several times over; each is a few kB of CPU data. */
export const BUILD_RETENTION_CAPACITY = 512;

/**
 * Install on `renderer` (a three WebGPU/WebGL renderer). Returns null, changing nothing, when the internals this relies
 * on are missing.
 */
export function installBuildRetention(renderer: unknown, capacity = BUILD_RETENTION_CAPACITY): BuildRetention | null {
  const host = renderer as RetentionInternals;
  const nodes = host._nodes;
  const pipelines = host._pipelines;
  if (
    !nodes ||
    !pipelines ||
    typeof nodes.delete !== 'function' ||
    typeof nodes.get !== 'function' ||
    typeof nodes.getForRenderCacheKey !== 'function' ||
    !(nodes.nodeBuilderCache instanceof Map) ||
    typeof pipelines.delete !== 'function' ||
    !(pipelines.caches instanceof Map) ||
    !pipelines.programs ||
    typeof pipelines.get !== 'function' ||
    typeof pipelines._releasePipeline !== 'function' ||
    typeof pipelines._releaseProgram !== 'function'
  )
    return null;
  const nodesDelete = nodes.delete;
  const pipelinesDelete = pipelines.delete;
  /** Insertion order is release order: the first entry is the oldest. Value: the cache key of the state. */
  const states = new Map<NodeBuilderStateLike, unknown>();
  const held = new Set<PipelineLike>();
  let enabled = true;

  const releaseState = (state: NodeBuilderStateLike, key: unknown): void => {
    states.delete(state);
    state.usedTimes--;
    // Only the entry this state still is: a newer build may have taken the key meanwhile.
    if (state.usedTimes === 0 && nodes.nodeBuilderCache!.get(key) === state) nodes.nodeBuilderCache!.delete(key);
  };
  const programs = (pipeline: PipelineLike) =>
    pipeline.isComputePipeline ? [pipeline.computeProgram] : [pipeline.vertexProgram, pipeline.fragmentProgram];
  const releasePipeline = (pipeline: PipelineLike): void => {
    held.delete(pipeline);
    // Mirrors three's Pipelines.delete for the reference this held.
    // Only entries that are still these objects: a renderer reset may have replaced its caches meanwhile.
    pipeline.usedTimes--;
    if (pipeline.usedTimes === 0 && pipelines.caches?.get(pipeline.cacheKey) === pipeline)
      pipelines._releasePipeline!.call(pipelines, pipeline);
    for (const program of programs(pipeline)) {
      if (!program) continue;
      program.usedTimes--;
      if (program.usedTimes === 0 && pipelines.programs?.[program.stage ?? '']?.get(program.code) === program)
        pipelines._releaseProgram!.call(pipelines, program);
    }
  };

  nodes.delete = function (this: unknown, object: unknown): unknown {
    if (enabled && (object as { isRenderObject?: boolean } | null)?.isRenderObject === true) {
      const state = nodes.get!.call(nodes, object)?.nodeBuilderState;
      if (state && state.usedTimes === 1 && !states.has(state)) {
        state.usedTimes++;
        states.set(state, nodes.getForRenderCacheKey!.call(nodes, object));
        if (states.size > capacity) {
          const [oldest, key] = states.entries().next().value as [NodeBuilderStateLike, unknown];
          releaseState(oldest, key);
        }
      } else if (state && states.has(state)) {
        // Released again after a reuse: it moves to the young end.
        const key = states.get(state);
        states.delete(state);
        states.set(state, key);
      }
    }
    return nodesDelete.call(this, object);
  };

  pipelines.delete = function (this: unknown, object: unknown): unknown {
    const pipeline = enabled ? pipelines.get!.call(pipelines, object)?.pipeline : undefined;
    if (pipeline && pipeline.usedTimes === 1 && !held.has(pipeline)) {
      pipeline.usedTimes++;
      for (const program of programs(pipeline)) if (program) program.usedTimes++;
      held.add(pipeline);
      if (held.size > capacity) releasePipeline(held.values().next().value as PipelineLike);
    } else if (pipeline && held.has(pipeline)) {
      held.delete(pipeline);
      held.add(pipeline);
    }
    return pipelinesDelete.call(this, object);
  };

  const releaseAll = (): void => {
    for (const [state, key] of [...states]) releaseState(state, key);
    for (const pipeline of [...held]) releasePipeline(pipeline);
  };

  return {
    get enabled() {
      return enabled;
    },
    set enabled(value: boolean) {
      if (value === enabled) return;
      enabled = value;
      if (!value) releaseAll();
    },
    get retainedStates() {
      return states.size;
    },
    get retainedPipelines() {
      return held.size;
    },
    restore() {
      releaseAll();
      nodes.delete = nodesDelete;
      pipelines.delete = pipelinesDelete;
    },
  };
}
