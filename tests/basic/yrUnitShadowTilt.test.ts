import { describe, expect, it } from 'vitest';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import {
  YR_UNIT_TILT as T,
  YR_UNIT_SHADOW_TILT as S,
  readYrUnitShadowTilt,
  readYrUnitTilt,
} from '../../src/games/yr/unitTilt';

describe('YR vehicle shadow ramp, separate from body draw tilt', () => {
  function fixture() {
    const bytes = new Uint8Array(0xc0_0000);
    const view = new DataView(bytes.buffer);
    const put = (at: number, value: number) => view.setUint32(at, value >>> 0, true);
    const unit = 0x20_0000,
      loco = 0x30_0000,
      items = 0x40_0000,
      cell = 0x50_0000;
    put(unit + T.locomotor, loco);
    put(loco, T.driveVtable);
    put(loco + T.linkedTo, unit);
    put(T.driveVtable + 0x28, 0x4b0410);
    put(unit + 0x9c, 2 * 256 + 127);
    put(unit + 0xa0, 3 * 256 + 255);
    put(S.cellItems, items);
    put(items + ((3 << 9) + 2) * 4, cell);
    bytes[cell + S.ramp] = 2;
    const at = T.rampMatrices + 2 * T.matrixBytes;
    view.setFloat32(at + 8, 0, true);
    view.setFloat32(at + 24, 0.5, true);
    view.setFloat32(at + 40, Math.sqrt(0.75), true);
    const m = createByteViewAccessor(bytes);
    return { bytes, put, unit, loco, cell, m };
  }

  it('uses the ramp of the current cell, not the locomotor ramp or its three-frame body blend', () => {
    const f = fixture();
    f.put(f.loco + T.currentRamp, 0);
    expect(readYrUnitTilt(f.m, f.unit, 100)).toEqual({ x: 0, y: 0, z: 1 });
    expect(readYrUnitShadowTilt(f.m, f.unit)!.x).toBe(0);
    expect(readYrUnitShadowTilt(f.m, f.unit)!.y).toBeCloseTo(-0.5, 6);
    expect(readYrUnitShadowTilt(f.m, f.unit)!.z).toBeCloseTo(Math.sqrt(0.75), 6);
    f.bytes[f.cell + S.ramp] = 0;
    expect(readYrUnitShadowTilt(f.m, f.unit)).toEqual({ x: 0, y: 0, z: 1 });
  });

  it('keeps a level locomotor body separate from its sloped native shadow', () => {
    const f = fixture();
    f.put(f.loco, T.levelVtables[3]!);
    f.put(T.levelVtables[3]! + 0x28, 0x55a7d0);
    expect(readYrUnitTilt(f.m, f.unit, 100)).toEqual({ x: 0, y: 0, z: 1 });
    expect(readYrUnitShadowTilt(f.m, f.unit)?.y).toBeCloseTo(-0.5, 6);
  });

  it('does not turn unknown locomotors, corrupt cells or off-map coordinates into flat shadows', () => {
    const f = fixture();
    f.put(T.driveVtable + 0x28, 0x401000);
    expect(readYrUnitShadowTilt(f.m, f.unit)).toBeUndefined();
    f.put(T.driveVtable + 0x28, 0x4b0410);
    f.bytes[f.cell + S.ramp] = 255;
    expect(readYrUnitShadowTilt(f.m, f.unit)).toBeUndefined();
    f.bytes[f.cell + S.ramp] = 0;
    f.put(f.unit + 0x9c, -1);
    expect(readYrUnitShadowTilt(f.m, f.unit)).toBeUndefined();
  });
});
