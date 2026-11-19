import { describe, expect, it } from 'vitest';
import type { TypeLibrary } from '../../ra2-assets/src/library';
import { buildOverlayInstances } from '../src/live/overlays';
import { buildSmudgeInstances } from '../src/live/smudges';

const terrain = { width: 1, height: 1, levels: new Uint8Array(1), exists: new Uint8Array([1]) };
const cells = {
  originX: 0,
  originY: 0,
  width: 1,
  height: 1,
  index: new Int16Array([0]),
  data: new Uint8Array(1),
  types: ['X'],
  revision: 1,
};

describe('empty cell frames do not request atlas pages', () => {
  it.each(['overlay', 'smudge'] as const)('keeps nonempty %s shadows while ignoring an empty body page', (kind) => {
    const lib = {
      overlays: {
        X: { sprite: 'art', frames: 1, palette: 'iso', remap: false, flat: true, drawOffset: [0, 0], lighting: 'full' },
      },
      smudges: {
        X: {
          sprite: 'art',
          frames: 1,
          width: 1,
          height: 1,
          palette: 'iso',
          remap: false,
          flat: true,
          drawOffset: [0, 0],
          lighting: 'full',
        },
      },
      sprites: {
        art: {
          palette: 'iso',
          remap: false,
          frames: [{ rect: [0, 0, 0, 0], offset: [0, 0], page: 99 }],
          shadows: [{ rect: [0, 0, 8, 8], offset: [0, 0], page: 3 }],
        },
      },
    } as unknown as TypeLibrary;
    const build = () =>
      kind === 'overlay'
        ? buildOverlayInstances(cells, lib, terrain, () => 'iso')
        : buildSmudgeInstances(cells, lib, terrain, {}, () => 'iso');
    const result = build();
    expect([...result.pages.keys()]).toEqual([3]);
    expect(result.pages.get(3)![0]!.shadow).toBe(true);
    expect([...result.missingTypes]).toEqual([]);
    lib.sprites.art!.shadows![0]!.rect = [0, 0, 8, 0];
    const empty = build();
    expect(empty.pages.size).toBe(0);
    expect([...empty.missingTypes]).toEqual([]);
  });
});
