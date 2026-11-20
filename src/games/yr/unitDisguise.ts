import type { GuestMemoryAccessor } from '../shared/memoryAccessor';
import { isPlausiblePointer, readAsciiZ, YR_STATE_GLOBALS } from './stateReader';

/**
 * YR 1.001 UnitClass::DrawAsVXL (0x73B470) asks TechnoClass::ShouldDrawAsNormal (0x70EE30,
 * virtual +0x440) for the current player, then requests the alternate type (+0xCC, argument true) only on false.
 * This is not an idle/moving heuristic: the engine owns disguise selection and clearing when moving/firing.
 *
 * 0x50B6F0 means locally controlled in a network session, human/player-controlled otherwise. Controlled owners
 * blink as the disguise for elapsed frames 8..55 modulo 256; enemies retain their real picture during the
 * disguise timer or in a cell with the local player's disguise-sensor count (0x4870F0, Cell +0xAC).
 */
export const YR_UNIT_DISGUISE = Object.freeze({
  flag: 0x1d8,
  startFrame: 0x1dc,
  timerStart: 0x1ec,
  timerLeft: 0x1f4,
  type: 0x518,
  owner: 0x21c,
  location: 0x9c,
  terrainTypeVtable: 0x7f5458,
  typeId: 0x24,
  human: 0x1ec,
  playerControl: 0x1ed,
  houseIndex: 0x30,
  session: 0xa8b238,
  cellItems: 0x13c,
  cellSensors: 0xac,
});

export interface YrTerrainDisguise {
  kind: 'terrain';
  type: string;
  /** The draw selector, not the underlying disguise flag. False still permits prewarming the selected art. */
  active: boolean;
}

export const YR_UNIT_DISGUISE_SIGNATURES: readonly { address: number; bytes: readonly number[] }[] = [
  { address: 0x73b4a3, bytes: [0xff, 0x92, 0x40, 0x04, 0x00, 0x00, 0x84, 0xc0, 0x75, 0x0f] },
  { address: 0x73b4b0, bytes: [0x6a, 0x01, 0x8b, 0xcd, 0xff, 0x92, 0xcc, 0x00, 0x00, 0x00] },
  { address: 0x70ee34, bytes: [0x8b, 0x96, 0xec, 0x01, 0x00, 0x00, 0x8b, 0x86, 0xf4, 0x01, 0x00, 0x00] },
  { address: 0x70ee94, bytes: [0x83, 0xc0, 0x40, 0x25, 0xff, 0x00, 0x00, 0x80] },
  { address: 0x70eea5, bytes: [0x83, 0xf8, 0x48, 0x7c, 0x42, 0x83, 0xf8, 0x77, 0x7f, 0x3d] },
  { address: 0x4870f6, bytes: [0x66, 0x39, 0x84, 0x51, 0xac, 0x00, 0x00, 0x00] },
  { address: 0x7465da, bytes: [0x8b, 0x86, 0x18, 0x05, 0x00, 0x00] },
  { address: 0x50b6f0, bytes: [0xa1, 0x38, 0xb2, 0xa8, 0x00, 0x85, 0xc0, 0x75, 0x1d] },
  { address: 0x50b716, bytes: [0x8b, 0x15, 0x4c, 0x3d, 0xa8, 0x00, 0x33, 0xc0, 0x3b, 0xca] },
  // TerrainTypeClass primary vtable's WhatAmI (+0x2C), and its constant result.
  { address: 0x7f5484, bytes: [0x30, 0xe3, 0x71, 0x00] },
  { address: 0x71e330, bytes: [0xb8, 0x25, 0x00, 0x00, 0x00, 0xc3] },
];

export function yrUnitDisguiseSignaturesMatch(memory: GuestMemoryAccessor): boolean {
  return YR_UNIT_DISGUISE_SIGNATURES.every(({ address, bytes }) =>
    bytes.every((value, index) => memory.u8(address + index) === value),
  );
}

/** Only terrain alternate types are admitted here; Spy/infantry techno disguises have a different draw path. */
export function readYrUnitDisguise(
  memory: GuestMemoryAccessor,
  unit: number,
  frame: number,
): YrTerrainDisguise | undefined {
  const d = YR_UNIT_DISGUISE;
  if (!isPlausiblePointer(memory, unit, d.type + 4) || memory.u8(unit + d.flag) !== 1) return undefined;
  const alternate = memory.u32(unit + d.type);
  if (!isPlausiblePointer(memory, alternate, d.typeId + 0x18)) return undefined;
  if (memory.u32(alternate) !== d.terrainTypeVtable) return undefined;
  const type = readAsciiZ(memory, alternate + d.typeId, 0x18);
  if (!type) return undefined;
  const owner = memory.u32(unit + d.owner);
  const local = memory.u32(YR_STATE_GLOBALS.localHouse);
  if (!isPlausiblePointer(memory, owner, d.playerControl + 1) || !isPlausiblePointer(memory, local, d.houseIndex + 4))
    return undefined;
  const controlled =
    memory.u32(d.session) !== 0
      ? owner === local
      : memory.u8(owner + d.human) !== 0 || memory.u8(owner + d.playerControl) !== 0;
  let active = false;
  if (controlled) {
    // JS remainder, like the signed x86 remainder here, does not wrap a negative elapsed time to positive.
    const phase = ((frame - memory.i32(unit + d.startFrame) + 64) | 0) % 256;
    active = phase >= 72 && phase <= 119;
  } else {
    const start = memory.i32(unit + d.timerStart);
    const left = memory.i32(unit + d.timerLeft);
    const remaining = start === -1 ? left : Math.max(0, left - (frame - start));
    if (remaining === 0) {
      const x = Math.floor(memory.i32(unit + d.location) / 256);
      const y = Math.floor(memory.i32(unit + d.location + 4) / 256);
      const index = memory.i32(local + d.houseIndex);
      if (x < 0 || x >= 512 || y < 0 || y >= 512 || index < 0 || index >= 24) return undefined;
      const items = memory.u32(YR_STATE_GLOBALS.map + d.cellItems);
      const slot = ((y << 9) + x) * 4;
      if (!isPlausiblePointer(memory, items, slot + 4)) return undefined;
      const cell = memory.u32(items + slot);
      if (!isPlausiblePointer(memory, cell, d.cellSensors + (index + 1) * 2)) return undefined;
      const count = (memory.u16(cell + d.cellSensors + index * 2) << 16) >> 16;
      active = count <= 0;
    }
  }
  return { kind: 'terrain', type, active };
}
