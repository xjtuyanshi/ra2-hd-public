import { describe, expect, it } from 'vitest';
import { FACTORY_TYPES, factorySide } from '../src/live/artAhead';
import { insideBounds } from '../src/live/liveView';

describe('units the houses of a match can build', () => {
  it('tells a house side from its construction yard or MCV', () => {
    expect(factorySide('GACNST')).toBe('allied');
    expect(factorySide('SMCV')).toBe('soviet');
    expect(factorySide('PCV')).toBe('yuri');
    expect(factorySide('HTNK')).toBeUndefined();
  });

  it('lists each side once per type, ground units first', () => {
    for (const types of Object.values(FACTORY_TYPES)) expect(new Set(types).size).toBe(types.length);
    expect(FACTORY_TYPES.allied.slice(0, 2)).toEqual(['CMIN', 'MTNK']);
    expect(FACTORY_TYPES.soviet).toContain('APOC');
    expect(FACTORY_TYPES.yuri).toContain('MIND');
  });
});

describe('off-view bounds', () => {
  const bounds = { left: 0, top: 0, right: 100, bottom: 100 };
  it('widens the box for buildings', () => {
    // Engine pixel x = (x - y) * 30 / 256: 20 cells along +x is 600 px, outside the box.
    const far = { x: 20 * 256, y: 0, z: 0 };
    expect(insideBounds(bounds, far)).toBe(false);
    expect(insideBounds(bounds, far, 480)).toBe(false);
    expect(insideBounds(bounds, { x: 12 * 256, y: 0, z: 0 }, 480)).toBe(true);
  });
});
