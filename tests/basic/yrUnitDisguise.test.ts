import { describe, expect, it } from 'vitest';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import { YR_STATE_GLOBALS as G } from '../../src/games/yr/stateReader';
import {
  YR_UNIT_DISGUISE as D,
  YR_UNIT_DISGUISE_SIGNATURES,
  readYrUnitDisguise,
  yrUnitDisguiseSignaturesMatch,
} from '../../src/games/yr/unitDisguise';

const UNIT = 0x20_0000;
const TYPE = 0x30_0000;
const OWNER = 0x40_0000;
const LOCAL = 0x50_0000;
const ITEMS = 0x60_0000;
const CELL = 0x70_0000;
const START = 1000;

function fixture() {
  const bytes = new Uint8Array(0xc0_0000);
  const view = new DataView(bytes.buffer);
  const u32 = (at: number, value: number) => view.setUint32(at, value >>> 0, true);
  const i32 = (at: number, value: number) => view.setInt32(at, value, true);
  const u16 = (at: number, value: number) => view.setUint16(at, value, true);
  bytes[UNIT + D.flag] = 1;
  u32(UNIT + D.type, TYPE);
  u32(TYPE, D.terrainTypeVtable);
  bytes.set(new TextEncoder().encode('TREE03\0'), TYPE + D.typeId);
  u32(UNIT + D.owner, OWNER);
  u32(G.localHouse, LOCAL);
  u32(LOCAL + D.houseIndex, 8);
  u32(UNIT + D.startFrame, START);
  i32(UNIT + D.timerStart, -1);
  u32(UNIT + D.location, 256);
  u32(UNIT + D.location + 4, 512);
  u32(G.map + D.cellItems, ITEMS);
  u32(ITEMS + ((2 << 9) + 1) * 4, CELL);
  const memory = createByteViewAccessor(bytes);
  return { bytes, view, u32, i32, u16, memory, read: (frame = START) => readYrUnitDisguise(memory, UNIT, frame) };
}

describe('YR native terrain disguise selector', () => {
  it('uses the selected tree and engine flag, never guesses from vehicle type or motion', () => {
    const f = fixture();
    const before = f.bytes.slice(UNIT, UNIT + 0x520);
    expect(f.read()).toEqual({ kind: 'terrain', type: 'TREE03', active: true });
    expect(f.bytes.slice(UNIT, UNIT + 0x520)).toEqual(before);
    f.bytes[UNIT + D.flag] = 0; // The native movement/fire path clears it.
    expect(f.read()).toBeUndefined();
    f.bytes[UNIT + D.flag] = 1;
    expect(f.read(START + 200)).toMatchObject({ type: 'TREE03', active: true });
    f.u32(TYPE, 0x7f6218); // A UnitType is not terrain art.
    expect(f.read()).toBeUndefined();
  });

  it('honours the enemy reveal timer and local cell disguise sensors', () => {
    const f = fixture();
    f.i32(UNIT + D.timerStart, START);
    f.i32(UNIT + D.timerLeft, 5);
    expect(f.read(START + 4)?.active).toBe(false);
    expect(f.read(START + 5)?.active).toBe(true);
    f.u16(CELL + D.cellSensors + 8 * 2, 1);
    expect(f.read(START + 5)?.active).toBe(false);
    f.u16(CELL + D.cellSensors + 8 * 2, 0);
    expect(f.read(START + 5)?.active).toBe(true);
    f.i32(UNIT + D.timerStart, -1);
    f.i32(UNIT + D.timerLeft, 5);
    expect(f.read(START + 500)?.active).toBe(false);
  });

  it.each([D.human, D.playerControl])('uses the exact controlled-owner blink boundaries (owner byte %i)', (flag) => {
    const f = fixture();
    f.bytes[OWNER + flag] = 1;
    const shown = (offset: number) => f.read(START + offset)?.active;
    expect(shown(7)).toBe(false);
    expect(shown(8)).toBe(true);
    expect(shown(55)).toBe(true);
    expect(shown(56)).toBe(false);
    expect(shown(263)).toBe(false);
    expect(shown(264)).toBe(true);
    // No positive wrap of a negative signed remainder.
    expect(shown(-256)).toBe(false);
  });

  it('uses local ownership, not the Human flag, in a network session', () => {
    const f = fixture();
    f.u32(D.session, 0x80_0000);
    f.bytes[OWNER + D.human] = 1;
    expect(f.read(START)?.active).toBe(true);
    f.u32(UNIT + D.owner, LOCAL);
    expect(f.read(START)?.active).toBe(false);
    expect(f.read(START + 8)?.active).toBe(true);
  });

  it('does not manufacture an alternate art record from corrupt pointers, flags or IDs', () => {
    const f = fixture();
    f.bytes[UNIT + D.flag] = 2;
    expect(f.read()).toBeUndefined();
    f.bytes[UNIT + D.flag] = 1;
    f.u32(UNIT + D.type, 0);
    expect(f.read()).toBeUndefined();
    f.u32(UNIT + D.type, TYPE);
    f.bytes[TYPE + D.typeId] = 0;
    expect(f.read()).toBeUndefined();
  });

  it('requires the draw-call, selector, sensor and terrain-class signatures', () => {
    const f = fixture();
    expect(yrUnitDisguiseSignaturesMatch(f.memory)).toBe(false);
    for (const { address, bytes } of YR_UNIT_DISGUISE_SIGNATURES) f.bytes.set(bytes, address);
    expect(yrUnitDisguiseSignaturesMatch(f.memory)).toBe(true);
    f.bytes[0x73b4a3] ^= 1;
    expect(yrUnitDisguiseSignaturesMatch(f.memory)).toBe(false);
  });
});
