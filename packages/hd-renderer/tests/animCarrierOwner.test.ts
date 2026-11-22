import { describe, expect, it } from 'vitest';
import { animOwner } from '../src/live/liveView';

const carriers = new Map([[20, { id: 10, owner: 3 }]]);
const para = { id: 10, uid: 20 };

describe('ownerless attached anims (paratrooper canopy, AltPalette)', () => {
  it("take their live carrier's house", () => {
    expect(animOwner(undefined, para, carriers)).toBe(3);
    expect(animOwner(-1, para, carriers)).toBe(3);
  });
  it('keep an owner the engine reported, and ignore a stale or missing carrier', () => {
    expect(animOwner(1, para, carriers)).toBe(1);
    expect(animOwner(-1, { id: 11, uid: 20 }, carriers)).toBe(-1);
    expect(animOwner(undefined, null, carriers)).toBeUndefined();
    expect(animOwner(undefined, para, undefined)).toBeUndefined();
  });
});
