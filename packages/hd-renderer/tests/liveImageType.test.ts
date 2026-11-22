import { describe, expect, it, vi } from 'vitest';
import { Group, Vector3 } from 'three/webgpu';
import type { LibraryType } from '../../ra2-assets/src/library';
import type { SpriteEntry, SpriteFrame, VoxelModel } from '../../ra2-assets/src/manifest';
import { LiveView, type LiveObject } from '../src/live/liveView';
import { LEVEL_HEIGHT } from '../src/world';

interface TestVisual {
  type: string;
  paletteKey: string;
  firstFrame: number;
  root: Group;
  mode: string;
  sprite?: string;
  libraryType?: LibraryType;
  pending?: boolean;
  alternateWarm?: boolean;
  lastMoveFrame?: number;
  firedFrame?: number;
  deadFrame?: number;
  motion?: unknown;
}

/** Exercise the real visual selection/cache methods with GPU construction replaced by a scene group. */
function visualView() {
  const types = new Map<string, LibraryType>();
  const models = new Map<string, VoxelModel>();
  for (const id of ['HARV', 'HORV', 'CMIN', 'CMON']) {
    types.set(id, {
      kind: 'vehicle',
      image: id,
      voxel: `${id}-voxel`,
      drawOffset: [0, 0],
      lighting: 'full',
      remap: true,
    });
    models.set(`${id}-voxel`, { id, palette: 'unit', normalsMode: 4, parts: [] });
  }
  const failed = new Set<string>();
  const state = {
    library: {
      library: { terrains: {} as Record<string, { sprite: string }>, sprites: {} as Record<string, SpriteEntry> },
      type: vi.fn((id: string) => types.get(id)),
      voxel: vi.fn((id: string) => models.get(id) ?? null),
      voxelType: vi.fn((voxel: string) => [...types].find(([, type]) => type.voxel === voxel)?.[0]),
      voxelFailed: vi.fn((voxel: string) => failed.has(voxel)),
    },
    cache: {
      voxels: new Map<string, VoxelModel>(),
      manifest: { sprites: {} as Record<string, SpriteEntry> },
      paletteRow: new Map([
        ['lib:unit@house0', 0],
        ['lib:unit@house1', 1],
      ]),
    },
    voxelUnits: {
      // Meshes are there (built off the main thread in a browser, see voxelSmoothPool.test.ts).
      geometryReady: vi.fn((_model: VoxelModel) => true),
      // False while the model's redraw projection is still loading: an instance built now would change look later.
      prepare: vi.fn((_model: VoxelModel, _palette: string, _key: string) => true),
      build: vi.fn((_model: VoxelModel, _palette: string, _key: string) => ({ root: new Group() })),
      dispose: vi.fn((unit: { root: Group }) => unit.root.removeFromParent()),
    },
    root: new Group(),
    visuals: new Map<number, TestVisual>(),
    appearances: new Map<number, { frame: number }>(),
    housePaletteKeys: new Map([
      [0, 'house0'],
      [1, 'house1'],
    ]),
    libraryPaletteKeys: new Map<string, string>(),
    warnedTypes: new Set<string>(),
    options: {},
    spritePool: {
      anchor: () => new Vector3(),
      take: (anchor: Vector3, frame: SpriteFrame, palette: string, push: number, shadow: boolean, flat?: boolean) => ({
        anchor,
        frame,
        palette,
        push,
        shadow,
        flat,
      }),
    },
    aheadPages: new Set<number>(),
  };
  const view = Object.assign(Object.create(LiveView.prototype), state) as {
    visualFor(object: LiveObject, colorIndex: number, frame: number): TestVisual;
    buildVisual(object: LiveObject, paletteKey: string, firstFrame: number): TestVisual;
    terrainDisguiseSprites(
      object: LiveObject,
      pose: LiveObject,
      visual: TestVisual,
      batch: Map<string, unknown[]>,
    ): void;
  };
  const object: LiveObject = {
    id: 1,
    uid: 1,
    kind: 'vehicle',
    type: 'HARV',
    owner: 0,
    x: 256,
    y: 512,
    z: 0,
    facingRaw: 0,
    health: 1,
    isSelected: false,
  };
  return { view, state, types, models, failed, object };
}

describe('live engine-selected draw images', () => {
  it('switches a native terrain disguise on the publication frame without changing identity or presentation motion', () => {
    const h = visualView();
    const motion = { shown: { x: 260, y: 515, z: 0 } };
    h.object.disguise = { kind: 'terrain', type: 'TREE03', active: false };
    const body = h.view.visualFor(h.object, 0, 10);
    Object.assign(body, { motion, lastMoveFrame: 7, firedFrame: 8 });
    h.object.disguise.active = true;
    const tree = h.view.visualFor(h.object, 0, 11);
    expect(tree).toMatchObject({ type: 'tree:TREE03', mode: 'terrain-sprite', firstFrame: 10 });
    expect(tree.motion).toBe(motion);
    expect(body.root.parent).toBeNull();
    expect(h.state.voxelUnits.dispose).toHaveBeenCalledWith(body);
    h.object.disguise.active = false; // Movement/firing or native controlled-owner blink.
    const restored = h.view.visualFor(h.object, 0, 12);
    expect(restored).toMatchObject({ type: 'HARV', mode: 'voxel', lastMoveFrame: 7, firedFrame: 8 });
    expect(restored.motion).toBe(motion);
    expect(tree.root.parent).toBeNull();
    expect(h.object).toMatchObject({ uid: 1, type: 'HARV', owner: 0 });
  });

  it('switches a Spy infantry disguise sprite and palette and projects airborne infantry shadows to the ground', () => {
    const h = visualView();
    const spyFrame: SpriteFrame = { rect: [0, 0, 20, 28], offset: [-10, -24], page: 3 };
    const e2Frame: SpriteFrame = { rect: [0, 0, 22, 28], offset: [-11, -24], page: 4 };
    const e2Shadow: SpriteFrame = { rect: [0, 0, 18, 10], offset: [-9, -6], page: 5 };
    const infShdw: SpriteFrame = { rect: [0, 0, 9, 5], offset: [-4, -2], page: 6 };
    for (const [id, sp, fr, sh] of [
      ['SPY', 'infantry:SPY', spyFrame, e2Shadow],
      ['E2', 'infantry:CONS', e2Frame, e2Shadow],
    ] as const) {
      h.types.set(id, {
        kind: 'infantry',
        image: id,
        sprite: sp,
        drawOffset: [0, 0],
        lighting: 'full',
        remap: true,
        infantry: { sequences: { Ready: { start: 0, count: 1, facingMultiplier: 0 } } },
      });
      h.state.library.library.sprites[sp] = { palette: 'unit', remap: true, frames: [fr], shadows: [sh] };
    }
    h.state.library.library.sprites['infantry:__INFSHDW'] = { palette: 'unit', remap: false, frames: [infShdw] };
    Object.assign(h.state.library, {
      typePages: (t: LibraryType) => (t.sprite === 'infantry:CONS' ? [4, 5] : [3, 5]),
      page: () => ({ width: 64, height: 64 }),
      hasHdPage: () => true,
    });
    Object.assign(h.view, {
      world: { terrain: { heightAt: () => 0, surfaceHeightAt: () => 0 } },
      picture: null,
    });
    const spy: LiveObject = {
      id: 2,
      uid: 2,
      kind: 'infantry',
      type: 'SPY',
      disguise: { kind: 'infantry', type: 'E2', owner: 1, active: true },
      owner: 0,
      x: 256,
      y: 512,
      z: 0,
      facingRaw: 0,
      health: 1,
      isSelected: false,
    };
    const disVisual = h.view.visualFor(spy, 1, 20);
    expect(disVisual).toMatchObject({ type: 'E2', paletteKey: 'house1', mode: 'library-sprite' });
    expect([...h.state.aheadPages]).toEqual([4, 5]);
    // Airborne infantry (z = 208 leptons = 2 levels above ground 0) casts INFSHDW on ground (y=0), not at flight height.
    spy.z = 208;
    const batch = new Map<number, { anchor: Vector3; frame: SpriteFrame; shadow: boolean }[]>();
    (
      h.view as unknown as {
        libraryInfantrySprites(
          o: LiveObject,
          p: { x: number; y: number; z: number; facing: number },
          v: TestVisual,
          b: typeof batch,
          f: number,
        ): void;
      }
    ).libraryInfantrySprites(spy, { x: 256, y: 512, z: 208, facing: 0 }, disVisual, batch, 20);
    const groundShadow = batch.get(-1 - 6)?.[0];
    const airBody = batch.get(4)?.[0];
    expect(groundShadow?.frame).toBe(infShdw);
    expect(groundShadow?.anchor.y).toBe(0);
    expect(airBody?.frame).toBe(e2Frame);
    expect(airBody?.anchor.y).toBeCloseTo(2 * LEVEL_HEIGHT);
  });

  it.each([
    ['TREE03', 'iso', 'full', true],
    ['TIBTRE01', 'unit', 'none', true],
    ['ROCK01', 'iso', 'full', false],
  ] as const)('renders disguise %s like the corresponding HD terrain class', (type, palette, lighting, windSway) => {
    const h = visualView();
    const frame: SpriteFrame = { rect: [0, 0, 33, 78], offset: [-16, -76] };
    const shadow: SpriteFrame = { rect: [40, 0, 74, 36], offset: [2, -34] };
    h.state.cache.manifest.sprites[`tree:${type}`] = {
      palette,
      remap: false,
      canvas: [155, 155],
      frames: [frame],
      shadows: [shadow],
    };
    h.object.disguise = { kind: 'terrain', type, active: true };
    const tree = h.view.visualFor(h.object, 0, 11);
    const batch = new Map<string, unknown[]>();
    h.view.terrainDisguiseSprites(h.object, { ...h.object, x: 384, y: 640, z: 104 }, tree, batch);
    expect(batch.get('map')).toEqual([
      expect.objectContaining({ frame: shadow, palette, shadow: true, flat: true, terrainShadow: true }),
      expect.objectContaining({
        frame,
        palette,
        shadow: false,
        houseConverter: false,
        lighting,
        windSway,
      }),
    ]);
    const cards = batch.get('map') as { anchor: Vector3 }[];
    expect(cards[0]!.anchor.toArray()).toEqual([1.5, LEVEL_HEIGHT, 2.5]);
    expect(cards[1]!.anchor.toArray()).toEqual(cards[0]!.anchor.toArray());
    expect(h.state.voxelUnits.build).not.toHaveBeenCalled();
  });

  it('prefers placed map-cache tree art and uses theater library terrains with terrain native depth for unplaced trees', () => {
    const h = visualView();
    const mapFrame: SpriteFrame = { rect: [0, 0, 40, 80], offset: [-20, -76] };
    const libFrame: SpriteFrame = { rect: [10, 10, 40, 80], offset: [-20, -76], page: 7 };
    const libShadow: SpriteFrame = { rect: [60, 10, 70, 34], offset: [2, -32], page: 7 };
    h.state.cache.manifest.sprites['tree:TREE04'] = {
      palette: 'iso',
      remap: false,
      canvas: [160, 160],
      frames: [mapFrame],
    };
    h.state.library.library.terrains = {
      TREE02: { sprite: 'tree:TREE02' },
      TREE04: { sprite: 'tree:TREE04' },
    };
    h.state.library.library.sprites['tree:TREE02'] = {
      palette: 'iso',
      remap: false,
      canvas: [160, 160],
      frames: [libFrame],
      shadows: [libShadow],
    };
    h.state.library.library.sprites['tree:TREE04'] = {
      palette: 'iso',
      remap: false,
      canvas: [160, 160],
      frames: [libFrame],
    };
    Object.assign(h.state.library, {
      page: vi.fn((page: number) => (page === 7 ? { width: 512, height: 512 } : null)),
      hasHdPage: vi.fn(() => true),
      hdPage: vi.fn(() => ({ width: 1024, height: 1024 })),
    });
    Object.assign(h.view, {
      world: { terrain: { heightAt: () => 0, surfaceHeightAt: () => 0 } },
    });

    // Placed on map: keeps the map's own atlas entry without queuing library terrain page 7.
    h.object.disguise = { kind: 'terrain', type: 'TREE04', active: true };
    const onMap = h.view.visualFor(h.object, 0, 10);
    expect(h.state.aheadPages.size).toBe(0);
    const mapBatch = new Map<string | number, unknown[]>();
    h.view.terrainDisguiseSprites(h.object, h.object, onMap, mapBatch as Map<string, unknown[]>);
    expect(mapBatch.get('map')).toEqual([
      expect.objectContaining({
        frame: mapFrame,
        palette: 'iso',
        nativeDepth: { mode: 'card', bottom: 3, bonus: 12, writer: true },
      }),
    ]);

    // Unplaced default disguise (TREE02): warms and draws from library page 7 with lib:iso and terrain native depth.
    h.object.disguise = { kind: 'terrain', type: 'TREE02', active: true };
    const unplaced = h.view.visualFor(h.object, 0, 11);
    expect([...h.state.aheadPages]).toEqual([7]);
    const libBatch = new Map<string | number, unknown[]>();
    h.view.terrainDisguiseSprites(h.object, h.object, unplaced, libBatch as Map<string, unknown[]>);
    expect(libBatch.get(7)).toEqual([
      expect.objectContaining({ frame: libShadow, palette: 'lib:iso', shadow: true, flat: true, terrainShadow: true }),
      expect.objectContaining({
        frame: libFrame,
        palette: 'lib:iso',
        shadow: false,
        lighting: 'full',
        windSway: true,
        nativeDepth: { mode: 'card', bottom: 3, bonus: 12, writer: true },
      }),
    ]);
  });
  it.each(['V3ROCKET', 'DMISL', 'CMISL'])(
    'house-remaps voxel aircraft %s even when its art records Remapable=no',
    (type) => {
      const h = visualView();
      const model: VoxelModel = { id: type, palette: 'unit', normalsMode: 4, parts: [] };
      h.types.set(type, {
        kind: 'aircraft',
        image: type,
        voxel: type,
        drawOffset: [0, 0],
        lighting: 'ambient',
        remap: false,
      });
      h.models.set(type, model);
      Object.assign(h.object, { type, kind: 'aircraft' });
      const first = h.view.visualFor(h.object, 0, 10);
      expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
        model,
        'lib:unit@house0',
        `${type}@lib:unit@house0`,
        '',
      );
      h.object.owner = 1;
      const second = h.view.visualFor(h.object, 1, 11);
      expect(second).not.toBe(first);
      expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
        model,
        'lib:unit@house1',
        `${type}@lib:unit@house1`,
        '',
      );
      // Missing owner data keeps the base palette rather than borrowing another house's cached geometry.
      h.view.buildVisual(h.object, '', 12);
      expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(model, 'lib:unit', `${type}@lib:unit`, '');
    },
  );

  it.each([
    ['HARV', 'HORV'],
    ['CMIN', 'CMON'],
  ])('draws %s as %s and rebuilds on both image transitions while retaining animation clocks', (type, imageType) => {
    const h = visualView();
    Object.assign(h.object, { type });
    const normal = h.view.visualFor(h.object, 0, 10);
    Object.assign(normal, { lastMoveFrame: 8, firedFrame: 9, deadFrame: 7 });
    expect(h.view.visualFor(h.object, 0, 11)).toBe(normal);
    h.object.imageType = imageType;
    const unloading = h.view.visualFor(h.object, 0, 12);
    expect(unloading).not.toBe(normal);
    expect(h.state.voxelUnits.dispose).toHaveBeenCalledWith(normal);
    expect(unloading).toMatchObject({ type: imageType, mode: 'voxel', lastMoveFrame: 8, firedFrame: 9, deadFrame: 7 });
    expect(unloading.libraryType).toBe(h.types.get(imageType));
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get(`${imageType}-voxel`),
      'lib:unit@house0',
      `${imageType}@lib:unit@house0`,
      '',
    );
    expect(h.state.root.children).toEqual([unloading.root]);
    expect(h.view.visualFor(h.object, 0, 13)).toBe(unloading);
    delete h.object.imageType;
    const finished = h.view.visualFor(h.object, 0, 14);
    expect(finished).not.toBe(unloading);
    expect(finished).toMatchObject({ type, mode: 'voxel', lastMoveFrame: 8, firedFrame: 9, deadFrame: 7 });
    expect(h.state.voxelUnits.build).toHaveBeenCalledTimes(3);
    expect(h.object.type).toBe(type);
  });

  it.each(['missing-type', 'no-art'])('retains the rules art when the image has %s', (missing) => {
    const h = visualView();
    const normal = h.view.visualFor(h.object, 0, 10);
    if (missing === 'missing-type') h.types.delete('HORV');
    else delete h.types.get('HORV')!.voxel;
    h.object.imageType = 'HORV';
    expect(h.view.visualFor(h.object, 0, 11)).toBe(normal);
    expect(h.view.buildVisual(h.object, 'house0', 10)).toMatchObject({ type: 'HARV', mode: 'voxel' });
  });

  it('uses image art from the map cache even without a library type', () => {
    const h = visualView();
    h.object.imageType = 'HORV';
    h.types.delete('HORV');
    const model = h.models.get('HORV-voxel')!;
    h.state.cache.voxels.set('HORV', model);
    expect(h.view.visualFor(h.object, 0, 10)).toMatchObject({ type: 'HORV', mode: 'voxel' });
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(model, 'unit', 'HORV@unit', '');
  });

  it('repaints a selected image on owner change and preserves motion/fire/death state', () => {
    const h = visualView();
    h.object.imageType = 'HORV';
    const first = h.view.visualFor(h.object, 0, 10);
    Object.assign(first, { lastMoveFrame: 8, firedFrame: 9, deadFrame: 7 });
    h.object.owner = 1;
    const captured = h.view.visualFor(h.object, 1, 11);
    expect(captured).not.toBe(first);
    expect(captured).toMatchObject({
      type: 'HORV',
      paletteKey: 'house1',
      lastMoveFrame: 8,
      firedFrame: 9,
      deadFrame: 7,
    });
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get('HORV-voxel'),
      'lib:unit@house1',
      'HORV@lib:unit@house1',
      '',
    );
  });

  it('keeps drawing the rules art while the selected image loads, then swaps once', () => {
    const h = visualView();
    const model = h.models.get('HORV-voxel')!;
    h.models.delete('HORV-voxel');
    const normal = h.view.visualFor(h.object, 0, 9);
    h.object.imageType = 'HORV';
    // The first unload of a match: the unloading model file has not arrived. The miner must not vanish.
    expect(h.view.visualFor(h.object, 0, 10)).toBe(normal);
    expect(normal).toMatchObject({ type: 'HARV', mode: 'voxel' });
    expect(normal.pending).toBeFalsy();
    expect(h.state.voxelUnits.dispose).not.toHaveBeenCalled();
    expect(h.state.root.children).toEqual([normal.root]);
    // The model arrived but its redraw projection has not: an instance built now would change look a moment later.
    h.models.set('HORV-voxel', model);
    h.state.voxelUnits.prepare.mockReturnValue(false);
    expect(h.view.visualFor(h.object, 0, 11)).toBe(normal);
    expect(h.state.voxelUnits.prepare).toHaveBeenLastCalledWith(model, 'lib:unit@house0', 'HORV@lib:unit@house0', '');
    expect(h.state.voxelUnits.build).toHaveBeenCalledTimes(1);
    h.state.voxelUnits.prepare.mockReturnValue(true);
    const unloading = h.view.visualFor(h.object, 0, 12);
    expect(unloading).not.toBe(normal);
    expect(unloading).toMatchObject({ type: 'HORV', mode: 'voxel' });
    expect(h.state.voxelUnits.dispose).toHaveBeenCalledWith(normal);
    expect(h.state.root.children).toEqual([unloading.root]);
    delete h.object.imageType;
    expect(h.view.visualFor(h.object, 0, 13)).toMatchObject({ type: 'HARV', mode: 'voxel' });
  });

  it('draws the rules art for an object first seen with an image that is still loading', () => {
    const h = visualView();
    h.models.delete('HORV-voxel');
    h.object.imageType = 'HORV';
    const first = h.view.visualFor(h.object, 0, 10);
    expect(first).toMatchObject({ type: 'HARV', mode: 'voxel' });
    expect(first.pending).toBeFalsy();
    expect(h.view.buildVisual(h.object, 'house0', 10)).toMatchObject({ type: 'HARV', mode: 'voxel' });
  });

  it('keeps one pending rules visual while both voxels are still loading and repaints it on owner change', () => {
    const h = visualView();
    const models = new Map(h.models);
    h.models.clear();
    const pending = h.view.visualFor(h.object, 0, 10);
    expect(pending).toMatchObject({ type: 'HARV', pending: true });
    h.object.imageType = 'HORV';
    expect(h.view.visualFor(h.object, 0, 11)).toBe(pending);
    expect(h.view.visualFor(h.object, 1, 12)).toMatchObject({ type: 'HARV', pending: true, paletteKey: 'house1' });
    // The image arriving first is drawn at once; the rules art is retried when unloading ends.
    h.models.set('HORV-voxel', models.get('HORV-voxel')!);
    expect(h.view.visualFor(h.object, 1, 13)).toMatchObject({ type: 'HORV', mode: 'voxel' });
    delete h.object.imageType;
    const retry = h.view.visualFor(h.object, 1, 14);
    expect(retry).toMatchObject({ type: 'HARV', pending: true });
    h.models.set('HARV-voxel', models.get('HARV-voxel')!);
    const ready = h.view.visualFor(h.object, 1, 15);
    expect(ready).not.toBe(retry);
    expect(ready).toMatchObject({ type: 'HARV', mode: 'voxel' });
  });

  it("loads a type's unloading image ahead of its first use and stops asking once it is ready", () => {
    const h = visualView();
    h.types.get('HARV')!.unloadingVoxel = 'HORV-voxel';
    const model = h.models.get('HORV-voxel')!;
    h.models.delete('HORV-voxel');
    const normal = h.view.visualFor(h.object, 0, 10);
    // Building the visual does not warm; every later frame asks until the model and its projection are ready.
    expect(h.state.voxelUnits.prepare).not.toHaveBeenCalled();
    h.view.visualFor(h.object, 0, 11);
    expect(h.state.library.voxel).toHaveBeenCalledWith('HORV-voxel');
    expect(h.state.voxelUnits.prepare).not.toHaveBeenCalled();
    expect(normal.alternateWarm).toBeFalsy();
    h.models.set('HORV-voxel', model);
    h.state.voxelUnits.prepare.mockReturnValue(false);
    h.view.visualFor(h.object, 0, 12);
    expect(h.state.voxelUnits.prepare).toHaveBeenLastCalledWith(model, 'lib:unit@house0', 'HORV@lib:unit@house0');
    expect(normal.alternateWarm).toBeFalsy();
    h.state.voxelUnits.prepare.mockReturnValue(true);
    h.view.visualFor(h.object, 0, 13);
    expect(normal.alternateWarm).toBe(true);
    const calls = h.state.voxelUnits.prepare.mock.calls.length;
    expect(h.view.visualFor(h.object, 0, 14)).toBe(normal);
    expect(h.state.voxelUnits.prepare).toHaveBeenCalledTimes(calls);
    // The warmed image then swaps in on the very frame the engine selects it.
    h.object.imageType = 'HORV';
    expect(h.view.visualFor(h.object, 0, 15)).toMatchObject({ type: 'HORV', mode: 'voxel' });
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(model, 'lib:unit@house0', 'HORV@lib:unit@house0', '');
  });

  it.each(['no unloading image', 'a failed model', 'no type for the voxel'])('stops warming with %s', (reason) => {
    const h = visualView();
    if (reason !== 'no unloading image') h.types.get('HARV')!.unloadingVoxel = 'HORV-voxel';
    if (reason === 'a failed model') {
      h.models.delete('HORV-voxel');
      h.failed.add('HORV-voxel');
    }
    if (reason === 'no type for the voxel') h.types.delete('HORV');
    const normal = h.view.visualFor(h.object, 0, 10);
    expect(h.view.visualFor(h.object, 0, 11)).toBe(normal);
    expect(normal.alternateWarm).toBe(true);
    expect(h.state.voxelUnits.prepare).not.toHaveBeenCalled();
    // A failed image never replaces the rules art, however long the engine selects it.
    h.object.imageType = 'HORV';
    if (reason === 'a failed model') expect(h.view.visualFor(h.object, 0, 12)).toBe(normal);
  });

  it('chooses library sprite art and map sprite ids from the image type', () => {
    const h = visualView();
    h.object.kind = 'infantry';
    h.object.imageType = 'HORV';
    const image = h.types.get('HORV')!;
    delete image.voxel;
    image.sprite = 'infantry:alternate';
    const sprite = h.view.buildVisual(h.object, 'house0', 10);
    expect(sprite).toMatchObject({ type: 'HORV', mode: 'library-sprite' });
    expect(sprite.libraryType).toBe(image);
    h.types.delete('HORV');
    h.object.kind = 'building';
    h.state.cache.manifest.sprites['building:HORV'] = { frames: [{}] };
    expect(h.view.buildVisual(h.object, 'house0', 10)).toMatchObject({
      type: 'HORV',
      mode: 'map-sprite',
      sprite: 'building:HORV',
    });
  });

  it('switches V3 and DRED to their spawn-away empty rack on the unprojected/original-art path, leaving BSUB intact', () => {
    const h = visualView();
    for (const [id, wo] of [
      ['V3', 'V3WO'],
      ['DRED', 'DREDWO'],
    ] as const) {
      h.types.set(id, {
        kind: 'vehicle',
        image: id,
        voxel: id,
        spawnAwayVoxel: wo,
        drawOffset: [0, 0],
        lighting: 'ambient',
        remap: true,
      });
      h.models.set(id, { id, palette: 'unit', normalsMode: 4, parts: [] });
      h.models.set(wo, { id: wo, palette: 'unit', normalsMode: 4, parts: [] });
    }
    h.types.set('BSUB', {
      kind: 'vehicle',
      image: 'BSUB',
      voxel: 'BSUB',
      drawOffset: [0, 0],
      lighting: 'ambient',
      remap: true,
    });
    h.models.set('BSUB', { id: 'BSUB', palette: 'unit', normalsMode: 4, parts: [] });

    Object.assign(h.object, { type: 'V3', spawnAway: false });
    const docked = h.view.visualFor(h.object, 0, 10);
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get('V3'),
      'lib:unit@house0',
      'V3@lib:unit@house0',
      '',
    );
    // Subsequent docked frame warms V3WO ahead of launch.
    expect(h.view.visualFor(h.object, 0, 11)).toBe(docked);
    expect(h.state.voxelUnits.prepare).toHaveBeenLastCalledWith(
      h.models.get('V3WO'),
      'lib:unit@house0',
      'V3WO@lib:unit@house0',
    );
    expect(docked.alternateWarm).toBe(true);

    // Rocket launches: V3 swaps to V3WO; once reloaded, restores V3.
    h.object.spawnAway = true;
    const launched = h.view.visualFor(h.object, 0, 12);
    expect(launched).not.toBe(docked);
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get('V3WO'),
      'lib:unit@house0',
      'V3WO@lib:unit@house0',
      '',
    );
    h.object.spawnAway = false;
    const reloaded = h.view.visualFor(h.object, 0, 13);
    expect(reloaded).not.toBe(launched);
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get('V3'),
      'lib:unit@house0',
      'V3@lib:unit@house0',
      '',
    );

    // DRED uses the same binary spawnAway switch; BSUB has no NoSpawnAlt/spawnAwayVoxel and never swaps.
    Object.assign(h.object, { uid: 2, type: 'DRED', spawnAway: true });
    h.view.visualFor(h.object, 0, 14);
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get('DREDWO'),
      'lib:unit@house0',
      'DREDWO@lib:unit@house0',
      '',
    );
    Object.assign(h.object, { uid: 3, type: 'BSUB', spawnAway: undefined });
    const bsub = h.view.visualFor(h.object, 0, 15);
    expect(h.view.visualFor(h.object, 0, 16)).toBe(bsub);
    expect(h.state.voxelUnits.build).toHaveBeenLastCalledWith(
      h.models.get('BSUB'),
      'lib:unit@house0',
      'BSUB@lib:unit@house0',
      '',
    );
  });

  it('falls back to the normal 3D page when spawn-away is unbaked, and binds spawn-away + V3WO geometry when baked', () => {
    const h = visualView();
    h.types.set('V3', {
      kind: 'vehicle',
      image: 'V3',
      voxel: 'V3',
      spawnAwayVoxel: 'V3WO',
      drawOffset: [0, 0],
      lighting: 'ambient',
      remap: true,
    });
    const v3Parts = [{ role: 'body' as const, sections: [] }];
    const v3woParts = [{ role: 'body' as const, sections: [] }];
    h.models.set('V3', { id: 'V3', palette: 'unit', normalsMode: 4, parts: v3Parts });
    h.models.set('V3WO', { id: 'V3WO', palette: 'unit', normalsMode: 4, parts: v3woParts });

    let hasSpawnVariant = false;
    Object.assign(h.state.voxelUnits, {
      hasProjectionCandidate: vi.fn((type: string) => type === 'V3'),
      hasProjection: vi.fn((type: string) => type === 'V3'),
      hasVariantByType: vi.fn(
        (type: string, variant: string) => type === 'V3' && variant === 'spawn-away' && hasSpawnVariant,
      ),
    });

    // Unbaked spawn-away on a page-based V3: stays on normal V3 page instead of popping to unpainted V3WO voxels.
    Object.assign(h.object, { type: 'V3', spawnAway: false });
    const normal = h.view.visualFor(h.object, 0, 10);
    h.object.spawnAway = true;
    expect(h.view.visualFor(h.object, 0, 11)).toBe(normal);
    expect(h.state.voxelUnits.build).toHaveBeenCalledTimes(1);

    // Once V3's spawn-away page variant exists: switches to variant 'spawn-away' and wraps V3WO's missile-free geometry.
    hasSpawnVariant = true;
    const emptyRack = h.view.visualFor(h.object, 0, 12);
    expect(emptyRack).not.toBe(normal);
    const [builtModel, builtPal, builtKey, builtVariant] = h.state.voxelUnits.build.mock.calls.at(-1)! as unknown as [
      VoxelModel,
      string,
      string,
      string,
    ];
    expect(builtModel.id).toBe('V3');
    expect(builtModel.parts).toBe(v3woParts);
    expect(builtPal).toBe('lib:unit@house0');
    expect(builtKey).toBe('V3@lib:unit@house0:spawn-away#spawn-away');
    expect(builtVariant).toBe('spawn-away');
  });
});
