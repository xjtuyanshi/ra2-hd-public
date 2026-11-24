import { describe, expect, it } from 'vitest';
import { parseLookTier } from '../src/live/lookTier';

describe('16 GB look tier switches (opt-in, mem5 round 3)', () => {
  it('is off unless asked for', () => {
    expect(parseLookTier(null)).toBeNull();
    expect(parseLookTier('off')).toBeNull();
    expect(parseLookTier('bogus')).toBeNull();
  });
  it('parses each switch alone and all together', () => {
    expect(parseLookTier('nomat')).toEqual({ noMaterials: true, skipLevel0: false, halfCapture: false });
    expect(parseLookTier('mip1')).toEqual({ noMaterials: false, skipLevel0: true, halfCapture: false });
    expect(parseLookTier('halfcap')).toEqual({ noMaterials: false, skipLevel0: false, halfCapture: true });
    expect(parseLookTier('16gb')).toEqual({ noMaterials: true, skipLevel0: true, halfCapture: true });
    expect(parseLookTier('nomat,halfcap')).toEqual({ noMaterials: true, skipLevel0: false, halfCapture: true });
  });
  it('the Mac mini preset adds the harder switches (mem6)', () => {
    expect(parseLookTier('mini')).toEqual({
      noMaterials: true,
      skipLevel0: true,
      halfCapture: true,
      skipLevel0All: true,
      halfProjections: true,
    });
    expect(parseLookTier('vehhalf')).toEqual({
      noMaterials: false,
      skipLevel0: false,
      halfCapture: false,
      halfProjections: true,
    });
    expect(parseLookTier('mip1all')?.skipLevel0All).toBe(true);
  });
});
