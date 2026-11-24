import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three/webgpu';
import { HdRenderer } from '../src/HdRenderer';
import { LiveView } from '../src/live/liveView';

describe('start-camera readiness', () => {
  it('requires nearby enemy art but does not wait for a distant local unit', () => {
    const point = { kind: 'vehicle', type: 'TANK', x: 256, y: 256, z: 0 };
    const library = { failedDemandPage: false, type: () => undefined };
    const visuals = new Map<number, { mode: string }>([[1, { mode: 'voxel' }]]);
    const view = Object.assign(Object.create(LiveView.prototype), {
      visibleFirst: true,
      warming: false,
      warmMerged: false,
      current: {
        snapshot: {
          frame: 1,
          localHouse: 0,
          objects: [
            { ...point, uid: 1, owner: 0 },
            { ...point, uid: 2, owner: 1 },
            { ...point, uid: 3, owner: 0, x: 25600, y: 25600 },
          ],
        },
      },
      nearViewBounds: () => ({ left: -100, top: -100, right: 100, bottom: 100 }),
      library,
      cache: {},
      visuals,
    }) as LiveView;
    expect(view.localArtComplete).toBe(false);
    visuals.set(2, { mode: 'voxel' });
    expect(view.localArtComplete).toBe(true);
    library.failedDemandPage = true;
    expect(view.localArtComplete).toBe(false);
  });

  it('waits for demanded pages and a visible projection, not unrelated warm work', () => {
    const shown = new Group();
    const hidden = new Group();
    hidden.visible = false;
    const library = { loading: 10, loadingDemand: 0 };
    const effects = { loading: 20, loadingDemand: 0 };
    const units = { loading: 30, pendingRoot: vi.fn((_root: Group) => false) };
    const state = {
      visibleFirst: true,
      current: { snapshot: { frame: 1 } },
      library,
      effectArt: effects,
      voxelUnits: units,
      waitingArt: 0,
      visuals: new Map([
        [1, { root: shown, mode: 'voxel' }],
        [2, { root: hidden, mode: 'placeholder', pending: true }],
      ]),
      cache: { voxels: new Map() },
    };
    const view = Object.assign(Object.create(LiveView.prototype), state) as LiveView;
    expect(view.loadingArt()).toBe(0);
    library.loadingDemand = 2;
    effects.loadingDemand = 1;
    units.pendingRoot.mockReturnValue(true);
    expect(view.loadingArt()).toBe(4);
    expect(units.pendingRoot.mock.calls.every(([root]) => root === shown)).toBe(true);
    Object.assign(view, { visibleFirst: false });
    expect(view.loadingArt()).toBe(60);
  });

  it('cancels only speculative warming and retains the ordinary render pipeline', () => {
    const pipeline = {};
    const hd = Object.assign(Object.create(HdRenderer.prototype), {
      pipeline,
      pipelineKey: 'same',
      warmQueue: [false],
      warmSlicer: {},
      warmPace: {},
      warmMist: true,
      settingsPipelineKey: () => 'same',
    }) as HdRenderer;
    expect(hd.warming).toBe(true);
    hd.cancelWarm();
    expect(hd.warming).toBe(false);
    expect((hd as unknown as { pipeline: unknown }).pipeline).toBe(pipeline);
  });
});
