import { describe, expect, it } from 'vitest';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import { YR_STATE_GLOBALS as G } from '../../src/games/yr/stateReader';
import {
  YR_INFANTRY_DISGUISE_SIGNATURES,
  YR_UNIT_DISGUISE as D,
  YR_UNIT_DISGUISE_SIGNATURES,
  readYrDisguiseBlend,
  readYrInfantryDisguise,
  readYrUnitDisguise,
  yrInfantryDisguiseSignaturesMatch,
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
  it("fades the controlled owner's own disguise around the blink (0x70ED80) and never an enemy's", () => {
    const f = fixture();
    const blend = (offset: number) => readYrDisguiseBlend(f.memory, UNIT, START + offset);
    expect(blend(0)).toBeUndefined(); // Enemy view: opaque.
    f.bytes[OWNER + D.human] = 1;
    // Phase = offset + 64: 64..67 25 %, 68..75 50 %, 76..79 25 %, opaque, 112..115 25 %, 116..123 50 %, 124..127 25 %.
    expect([-1, 0, 3, 4, 11, 12, 15, 16, 47, 48, 52, 59, 60, 63, 64].map(blend)).toEqual([
      undefined,
      0.75,
      0.75,
      0.5,
      0.5,
      0.75,
      0.75,
      undefined,
      undefined,
      0.75,
      0.5,
      0.5,
      0.75,
      0.75,
      undefined,
    ]);
    f.bytes[UNIT + D.flag] = 0; // Not disguised: the callers do not ask.
    expect(blend(4)).toBeUndefined();
  });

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

  it('resolves Spy infantry disguises, default side disguises, disguise house colours and blink/sensor gates', () => {
    const f = fixture();
    const ENEMY_HOUSE = 0x58_0000;
    const RULES = 0x90_0000;
    const DEF_INF = 0x34_0000;
    f.u32(TYPE, D.infantryTypeVtable);
    f.bytes.set(new TextEncoder().encode('E2\0'), TYPE + D.typeId);
    f.u32(UNIT + D.disguisedHouse, ENEMY_HOUSE);
    f.u32(ENEMY_HOUSE + D.houseIndex, 3);
    const houseIndex = new Map([
      [OWNER, 0],
      [ENEMY_HOUSE, 3],
      [LOCAL, 8],
    ]);
    expect(readYrInfantryDisguise(f.memory, UNIT, START, houseIndex)).toEqual({
      kind: 'infantry',
      type: 'E2',
      owner: 3,
      active: true,
    });
    // Controlled Spy blinks as disguise on frames 8..55 mod 256, otherwise shows SPY.
    f.bytes[OWNER + D.human] = 1;
    expect(readYrInfantryDisguise(f.memory, UNIT, START + 7, houseIndex)?.active).toBe(false);
    expect(readYrInfantryDisguise(f.memory, UNIT, START + 8, houseIndex)?.active).toBe(true);
    // Null Disguise (+0x518 == 0) falls back to CurrentPlayer side default (Rules +0xD58/+0xD5C/+0xD60).
    f.bytes[OWNER + D.human] = 0;
    f.u32(UNIT + D.type, 0);
    f.u32(UNIT + D.disguisedHouse, 0);
    f.u32(LOCAL + D.sideIndex, 1);
    f.u32(D.rules, RULES);
    f.u32(RULES + D.defaultSovietDisguise, DEF_INF);
    f.u32(DEF_INF, D.infantryTypeVtable);
    f.bytes.set(new TextEncoder().encode('E2\0'), DEF_INF + D.typeId);
    expect(readYrInfantryDisguise(f.memory, UNIT, START, houseIndex)).toEqual({
      kind: 'infantry',
      type: 'E2',
      owner: 8,
      active: true,
    });
    for (const { address, bytes } of [...YR_UNIT_DISGUISE_SIGNATURES, ...YR_INFANTRY_DISGUISE_SIGNATURES])
      f.bytes.set(bytes, address);
    expect(yrInfantryDisguiseSignaturesMatch(f.memory)).toBe(true);
    f.bytes[0x518ddf] ^= 1;
    expect(yrInfantryDisguiseSignaturesMatch(f.memory)).toBe(false);
  });
});
