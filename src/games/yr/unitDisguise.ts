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
  disguisedHouse: 0x51c,
  owner: 0x21c,
  location: 0x9c,
  terrainTypeVtable: 0x7f5458,
  infantryTypeVtable: 0x7eb610,
  typeId: 0x24,
  sideIndex: 0x1e8,
  human: 0x1ec,
  playerControl: 0x1ed,
  houseIndex: 0x30,
  rules: 0x8871e0,
  defaultAlliedDisguise: 0xd58,
  defaultSovietDisguise: 0xd5c,
  defaultThirdDisguise: 0xd60,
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

export interface YrInfantryDisguise {
  kind: 'infantry';
  type: string;
  /** Validated house array index returned by InfantryClass::GetDisguiseHouse(true) (0x5226C0 -> +0x30). */
  owner?: number;
  /** False when ShouldDrawAsNormal(CurrentPlayer) (0x70EE30) selects the real Spy art (blink or sensor reveal). */
  active: boolean;
}

export type YrDisguise = YrTerrainDisguise | YrInfantryDisguise;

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
  // TechnoClass +0x43C blend flags (0x70ED80): the phase add/mask and its first and last window bounds.
  { address: 0x70edc7, bytes: [0x83, 0xc0, 0x40, 0x25, 0xff, 0x00, 0x00, 0x80] },
  { address: 0x70edd8, bytes: [0x83, 0xf8, 0x40, 0x7c, 0x3e, 0x83, 0xf8, 0x44] },
  { address: 0x70ee11, bytes: [0x3d, 0x80, 0x00, 0x00, 0x00, 0x7d, 0x03, 0x83, 0xce, 0x02] },
];

/**
 * YR 1.001 InfantryClass::ImageChooser (0x518D80) and TechnoClass::GetRemapColour (0x705D70) both gate disguise
 * substitution through TechnoClass::ShouldDrawAsNormal(CurrentPlayer) (+0x440 = 0x70EE30), then call
 * InfantryClass::GetDisguise(true) (+0xCC = 0x522640) and InfantryClass::GetDisguiseHouse(true) (+0xD0 = 0x5226C0).
 */
export const YR_INFANTRY_DISGUISE_SIGNATURES: readonly { address: number; bytes: readonly number[] }[] = [
  { address: 0x518ddf, bytes: [0xff, 0x92, 0x40, 0x04, 0x00, 0x00, 0x84, 0xc0, 0x75, 0x13] },
  { address: 0x518dec, bytes: [0x6a, 0x01, 0x8b, 0xcd, 0xff, 0x92, 0xcc, 0x00, 0x00, 0x00] },
  { address: 0x52266a, bytes: [0x8b, 0x86, 0x18, 0x05, 0x00, 0x00, 0x85, 0xc0] },
  { address: 0x52267d, bytes: [0x8b, 0x80, 0xe8, 0x01, 0x00, 0x00, 0x85, 0xc0] },
  { address: 0x52268e, bytes: [0x8b, 0x81, 0x58, 0x0d, 0x00, 0x00] },
  { address: 0x5226ea, bytes: [0x8b, 0x86, 0x1c, 0x05, 0x00, 0x00, 0x85, 0xc0] },
  { address: 0x705dab, bytes: [0xff, 0x92, 0x40, 0x04, 0x00, 0x00, 0x84, 0xc0, 0x75, 0x34] },
  { address: 0x705db7, bytes: [0x6a, 0x01, 0x8b, 0xce, 0xff, 0x92, 0xd0, 0x00, 0x00, 0x00] },
  // InfantryTypeClass primary vtable's WhatAmI (+0x2C), and its constant result (0x10).
  { address: 0x7eb63c, bytes: [0x40, 0x4d, 0x52, 0x00] },
  { address: 0x524d40, bytes: [0xb8, 0x10, 0x00, 0x00, 0x00, 0xc3] },
];

export function yrUnitDisguiseSignaturesMatch(memory: GuestMemoryAccessor): boolean {
  return YR_UNIT_DISGUISE_SIGNATURES.every(({ address, bytes }) =>
    bytes.every((value, index) => memory.u8(address + index) === value),
  );
}

export function yrInfantryDisguiseSignaturesMatch(memory: GuestMemoryAccessor): boolean {
  return (
    yrUnitDisguiseSignaturesMatch(memory) &&
    YR_INFANTRY_DISGUISE_SIGNATURES.every(({ address, bytes }) =>
      bytes.every((value, index) => memory.u8(address + index) === value),
    )
  );
}

function readDisguiseActive(memory: GuestMemoryAccessor, techno: number, local: number, frame: number): boolean | null {
  const d = YR_UNIT_DISGUISE;
  const owner = memory.u32(techno + d.owner);
  if (!isPlausiblePointer(memory, owner, d.playerControl + 1) || !isPlausiblePointer(memory, local, d.houseIndex + 4))
    return null;
  const controlled =
    memory.u32(d.session) !== 0
      ? owner === local
      : memory.u8(owner + d.human) !== 0 || memory.u8(owner + d.playerControl) !== 0;
  if (controlled) {
    // JS remainder, like the signed x86 remainder here, does not wrap a negative elapsed time to positive.
    const phase = ((frame - memory.i32(techno + d.startFrame) + 64) | 0) % 256;
    return phase >= 72 && phase <= 119;
  }
  const start = memory.i32(techno + d.timerStart);
  const left = memory.i32(techno + d.timerLeft);
  const remaining = start === -1 ? left : Math.max(0, left - (frame - start));
  if (remaining !== 0) return false;
  const x = Math.floor(memory.i32(techno + d.location) / 256);
  const y = Math.floor(memory.i32(techno + d.location + 4) / 256);
  const index = memory.i32(local + d.houseIndex);
  if (x < 0 || x >= 512 || y < 0 || y >= 512 || index < 0 || index >= 24) return null;
  const items = memory.u32(YR_STATE_GLOBALS.map + d.cellItems);
  const slot = ((y << 9) + x) * 4;
  if (!isPlausiblePointer(memory, items, slot + 4)) return null;
  const cell = memory.u32(items + slot);
  if (!isPlausiblePointer(memory, cell, d.cellSensors + (index + 1) * 2)) return null;
  const count = (memory.u16(cell + d.cellSensors + index * 2) << 16) >> 16;
  return count <= 0;
}

/**
 * Draw opacity the engine gives a disguised techno around its owner's blink, or undefined when drawn opaque.
 * YR 1.001 TechnoClass virtual +0x43C (0x70ED80) ORs translucency blitter flags into the body draw from the same phase
 * as ShouldDrawAsNormal, `(frame - start + 64) mod 256`: 64..67 and 76..79 TransLucent25 (0x2), 68..75 TransLucent50
 * (0x4), and again 112..115 / 116..123 / 124..127 — so the tank fades into the tree and back. Every caller (DrawSHP
 * 0x706317 / 0x706741, 0x707096, UnitClass 0x73B29A) asks only when the owner is controlled (0x50B6F0) and
 * IsDisguised (+0xC4 = byte +0x1D8): enemies never see the fade.
 */
export function readYrDisguiseBlend(memory: GuestMemoryAccessor, techno: number, frame: number): number | undefined {
  const d = YR_UNIT_DISGUISE;
  if (!isPlausiblePointer(memory, techno, d.owner + 4) || memory.u8(techno + d.flag) !== 1) return undefined;
  const owner = memory.u32(techno + d.owner);
  const local = memory.u32(YR_STATE_GLOBALS.localHouse);
  if (!isPlausiblePointer(memory, owner, d.playerControl + 1)) return undefined;
  const controlled =
    memory.u32(d.session) !== 0
      ? owner === local
      : memory.u8(owner + d.human) !== 0 || memory.u8(owner + d.playerControl) !== 0;
  if (!controlled) return undefined;
  return yrDisguiseBlendAt(((frame - memory.i32(techno + d.startFrame) + 64) | 0) % 256);
}

/** Opacity for a blink phase (see readYrDisguiseBlend); a negative signed remainder, like the engine's, is opaque. */
export function yrDisguiseBlendAt(phase: number): number | undefined {
  if ((phase >= 64 && phase < 68) || (phase >= 76 && phase < 80)) return 0.75;
  if (phase >= 68 && phase < 76) return 0.5;
  if ((phase >= 112 && phase < 116) || (phase >= 124 && phase < 128)) return 0.75;
  if (phase >= 116 && phase < 124) return 0.5;
  return undefined;
}

/** Terrain alternate types for UnitClass (Mirage Tank); Spy/infantry disguises use readYrInfantryDisguise. */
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
  const local = memory.u32(YR_STATE_GLOBALS.localHouse);
  const active = readDisguiseActive(memory, unit, local, frame);
  if (active === null) return undefined;
  return { kind: 'terrain', type, active };
}

/**
 * InfantryClass disguise selector (Spy): reproduces InfantryClass::GetDisguise(true) (0x522640),
 * InfantryClass::GetDisguiseHouse(true) (0x5226C0) and TechnoClass::ShouldDrawAsNormal(CurrentPlayer) (0x70EE30).
 */
export function readYrInfantryDisguise(
  memory: GuestMemoryAccessor,
  infantry: number,
  frame: number,
  houseIndex?: ReadonlyMap<number, number>,
): YrInfantryDisguise | undefined {
  const d = YR_UNIT_DISGUISE;
  if (!isPlausiblePointer(memory, infantry, d.disguisedHouse + 4) || memory.u8(infantry + d.flag) !== 1)
    return undefined;
  const local = memory.u32(YR_STATE_GLOBALS.localHouse);
  let alternate = memory.u32(infantry + d.type);
  if (alternate === 0) {
    if (!isPlausiblePointer(memory, local, d.sideIndex + 4)) return undefined;
    const rules = memory.u32(d.rules);
    const side = memory.i32(local + d.sideIndex);
    const ruleOffset =
      side === 0 ? d.defaultAlliedDisguise : side === 1 ? d.defaultSovietDisguise : d.defaultThirdDisguise;
    if (!isPlausiblePointer(memory, rules, ruleOffset + 4)) return undefined;
    alternate = memory.u32(rules + ruleOffset);
  }
  if (!isPlausiblePointer(memory, alternate, d.typeId + 0x18)) return undefined;
  if (memory.u32(alternate) !== d.infantryTypeVtable) return undefined;
  const type = readAsciiZ(memory, alternate + d.typeId, 0x18);
  if (!type) return undefined;
  const active = readDisguiseActive(memory, infantry, local, frame);
  if (active === null) return undefined;
  const housePtr = memory.u32(infantry + d.disguisedHouse) || local;
  let owner: number | undefined;
  if (houseIndex) {
    owner = houseIndex.get(housePtr);
  } else if (isPlausiblePointer(memory, housePtr, d.houseIndex + 4)) {
    const idx = memory.i32(housePtr + d.houseIndex);
    if (idx >= 0 && idx < 24) owner = idx;
  }
  return { kind: 'infantry', type, ...(owner !== undefined ? { owner } : {}), active };
}
