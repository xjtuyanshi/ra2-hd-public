import type { GameRenderLineTrail, GameRenderPoint } from '../renderState';
import type { GuestMemoryAccessor } from '../shared/memoryAccessor';
import { isPlausiblePointer, readPointerVector } from './stateReader';

/**
 * YR 1.001 LineTrail, called only inside the executable-hash-gated effects reader.
 * Verified against the owner's gamemd.exe: constructor 0x556A20 registers in 0xABCB78 and initializes
 * 32 entries at +0x10 (XYZ, brightness; stride 16). Update 0x556B70 inserts at head +0x0C and ages
 * each brightness by +0x08. Draw 0x556C00 traverses head toward (head+31)%32, stops at an empty entry,
 * and draws each adjacent pair with the first entry's brightness; RGB is +0, owner object +4.
 * We read the existing ring, including a detached tail after impact, never advance or synthesize it.
 */
export const YR_LINE_TRAILS = Object.freeze({
  array: 0xabcb78,
  empty: 0xabcb50,
  bytes: 0x210,
  limit: 1024,
  points: 32,
});
export function readYrLineTrails(memory: GuestMemoryAccessor): GameRenderLineTrail[] {
  const result: GameRenderLineTrail[] = [];
  const pointers = readPointerVector(memory, YR_LINE_TRAILS.array, YR_LINE_TRAILS.limit) ?? [];
  const seen = new Set<number>();
  const point = (at: number): GameRenderPoint => ({ x: memory.i32(at), y: memory.i32(at + 4), z: memory.i32(at + 8) });
  const empty = point(YR_LINE_TRAILS.empty);
  const valid = (p: GameRenderPoint) =>
    (p.x !== empty.x || p.y !== empty.y || p.z !== empty.z) &&
    Math.abs(p.x) <= 512 * 256 &&
    Math.abs(p.y) <= 512 * 256 &&
    Math.abs(p.z) <= 32768;
  for (const id of pointers) {
    if (seen.has(id) || !isPlausiblePointer(memory, id, YR_LINE_TRAILS.bytes)) continue;
    seen.add(id);
    const head = memory.i32(id + 0xc),
      decrement = memory.i32(id + 8);
    if (head < 0 || head >= 32 || decrement < 0 || decrement > 510) continue;
    const segments: GameRenderLineTrail['segments'] = [];
    let index = head;
    for (let step = 0; step < 31; step++) {
      const at = id + 0x10 + index * 16,
        nextIndex = (index + 1) % 32;
      const intensity = memory.i32(at + 12);
      if (intensity <= 0 || intensity > 255) break;
      const source = point(at),
        target = point(id + 0x10 + nextIndex * 16);
      if (!valid(source) || !valid(target)) break;
      segments.push({ source, target, intensity });
      if (nextIndex === (head + 31) % 32) break;
      index = nextIndex;
    }
    if (segments.length)
      result.push({
        id,
        ownerId: memory.u32(id + 4),
        color: [memory.u8(id), memory.u8(id + 1), memory.u8(id + 2)],
        segments,
      });
  }
  return result;
}
