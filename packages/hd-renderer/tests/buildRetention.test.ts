import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error r186 exposes this internal module without a matching @types/three declaration.
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js';
// @ts-expect-error r186 exposes this internal module without a matching @types/three declaration.
import Pipelines from 'three/src/renderers/common/Pipelines.js';
import { installBuildRetention } from '../src/buildRetention';

/** three r186's own NodeManager and Pipelines (their caches and reference counts), without a GPU. */
function renderer() {
  const nodes = new NodeManager({}, {});
  const info = { destroyProgram: vi.fn() };
  const pipelines = new Pipelines({}, nodes, info);
  return { _nodes: nodes, _pipelines: pipelines, nodes, pipelines, info };
}

type Host = ReturnType<typeof renderer>;

/** A render object drawn with the build of `key` and the pipeline `pipelineKey`, as three's getForRender leaves it. */
function draw({ nodes, pipelines }: Host, key: string, pipelineKey = key) {
  const renderObject = { isRenderObject: true, initialCacheKey: key };
  let state = nodes.nodeBuilderCache.get(key);
  if (!state) nodes.nodeBuilderCache.set(key, (state = { usedTimes: 0 }));
  state.usedTimes++;
  nodes.get(renderObject).nodeBuilderState = state;
  let pipeline = pipelines.caches.get(pipelineKey);
  if (!pipeline) {
    const program = (stage: string) => {
      const code = `${stage}:${pipelineKey}`;
      let found = pipelines.programs[stage].get(code);
      if (!found) pipelines.programs[stage].set(code, (found = { usedTimes: 0, stage, code }));
      return found;
    };
    pipeline = {
      usedTimes: 0,
      cacheKey: pipelineKey,
      vertexProgram: program('vertex'),
      fragmentProgram: program('fragment'),
    };
    pipelines.caches.set(pipelineKey, pipeline);
  }
  pipeline.usedTimes++;
  pipeline.vertexProgram.usedTimes++;
  pipeline.fragmentProgram.usedTimes++;
  pipelines.get(renderObject).pipeline = pipeline;
  return renderObject;
}

/** What three's RenderObject.onDispose does for these two managers. */
function release({ nodes, pipelines }: Host, renderObject: object) {
  pipelines.delete(renderObject);
  nodes.delete(renderObject);
}

describe('shader build retention', () => {
  it('relies on three r186 freeing a build with its last render object', () => {
    const host = renderer();
    release(host, draw(host, 'a'));
    expect(host.nodes.nodeBuilderCache.has('a')).toBe(false);
    expect(host.pipelines.caches.has('a')).toBe(false);
    expect(host.info.destroyProgram).toHaveBeenCalledTimes(2);
  });

  it('keeps the build and pipeline of a released graph for the next object with its key', () => {
    const host = renderer();
    const retention = installBuildRetention(host)!;
    expect(retention).not.toBeNull();
    const first = draw(host, 'a');
    const state = host.nodes.get(first).nodeBuilderState;
    const pipeline = host.pipelines.get(first).pipeline;
    release(host, first);
    expect(host.nodes.nodeBuilderCache.get('a')).toBe(state);
    expect(host.pipelines.caches.get('a')).toBe(pipeline);
    expect(host.pipelines.programs.vertex.has('vertex:a')).toBe(true);
    expect(retention.retainedStates).toBe(1);
    // The next unit of the type finds them; its release does not take another reference.
    const second = draw(host, 'a');
    expect(host.nodes.get(second).nodeBuilderState).toBe(state);
    release(host, second);
    expect(state.usedTimes).toBe(1);
    expect(pipeline.usedTimes).toBe(1);
    expect(retention.retainedStates).toBe(1);
    expect(host.info.destroyProgram).not.toHaveBeenCalled();
  });

  it('releases the oldest beyond its capacity exactly as three would', () => {
    const host = renderer();
    const retention = installBuildRetention(host, 2)!;
    for (const key of ['a', 'b', 'c']) release(host, draw(host, key));
    expect(retention.retainedStates).toBe(2);
    expect(host.nodes.nodeBuilderCache.has('a')).toBe(false);
    expect(host.pipelines.caches.has('a')).toBe(false);
    expect(host.nodes.nodeBuilderCache.has('c')).toBe(true);
    expect(host.info.destroyProgram).toHaveBeenCalledTimes(2);
  });

  it('never releases what is still drawn, and the kill switch frees everything it held', () => {
    const host = renderer();
    const retention = installBuildRetention(host)!;
    const kept = draw(host, 'shared');
    release(host, draw(host, 'shared'));
    expect(retention.retainedStates).toBe(0);
    release(host, draw(host, 'gone'));
    retention.enabled = false;
    expect(host.nodes.nodeBuilderCache.has('gone')).toBe(false);
    expect(host.pipelines.caches.has('gone')).toBe(false);
    expect(host.nodes.nodeBuilderCache.has('shared')).toBe(true);
    release(host, kept);
    expect(host.nodes.nodeBuilderCache.has('shared')).toBe(false);
    retention.restore();
    expect(Object.prototype.hasOwnProperty.call(host.nodes, 'delete')).toBe(true);
  });

  it('installs nothing on a renderer without these internals', () => {
    expect(installBuildRetention({})).toBeNull();
  });
});
