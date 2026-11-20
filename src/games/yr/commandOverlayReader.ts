import type { GameCommandOverlay } from '../renderState';
import { GATE_JOURNAL, GATE_JOURNAL_MAGIC } from '../shared/guestGates';
import type { GuestMemoryAccessor } from '../shared/memoryAccessor';
import { YR_JOURNAL_KIND } from './tacticalPassthrough';

/**
 * Decodes the draw-argument journal that the passthrough gates keep in guest memory (src/games/shared/guestGates.ts,
 * `record`): the leaf arguments of DrawRectEx (drag band) and of the PLACE.SHP CC_Draw_Shape calls (placement grid),
 * exactly as the engine issued them in its last rendered frame. Nothing is inferred from game state here; a malformed
 * journal is unknown (null), never an empty set, so the native drawing is not replaced by silence.
 */
const DEREF = GATE_JOURNAL.derefOffsets;

export interface YrJournalRange {
  readonly address: number;
  readonly size: number;
}

export type YrCommandOverlayRead = { overlay: GameCommandOverlay; status: 'ok' } | { overlay: null; status: string };

export function readYrCommandOverlay(memory: GuestMemoryAccessor, range: YrJournalRange): GameCommandOverlay | null {
  return readYrCommandOverlayStatus(memory, range).overlay;
}

/** Same read, with the reason a journal is unknown (diagnostics: an unknown journal never replaces native drawing). */
export function readYrCommandOverlayStatus(memory: GuestMemoryAccessor, range: YrJournalRange): YrCommandOverlayRead {
  const fail = (status: string): YrCommandOverlayRead => ({ overlay: null, status });
  try {
    const { address, size } = range;
    if (address < 0x10000 || address % 0x1000 || size < GATE_JOURNAL.records + GATE_JOURNAL.recordSize)
      return fail('range');
    if (memory.isRangeAvailable?.(address, size) === false) return fail('unmirrored');
    const bytes = memory.bytes(address, size);
    if (bytes.length !== size) return fail('short');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const capacity = Math.floor((size - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize);
    if (
      view.getUint32(GATE_JOURNAL.magic, true) !== GATE_JOURNAL_MAGIC ||
      view.getUint32(GATE_JOURNAL.version, true) !== 1 ||
      view.getUint32(GATE_JOURNAL.recordBytes, true) !== GATE_JOURNAL.recordSize ||
      view.getUint32(GATE_JOURNAL.capacity, true) !== capacity
    )
      return fail('header');
    const pointer = view.getUint32(GATE_JOURNAL.writePointer, true);
    const first = address + GATE_JOURNAL.records;
    const used = pointer - first;
    if (used < 0 || used % GATE_JOURNAL.recordSize || used / GATE_JOURNAL.recordSize > capacity) return fail('pointer');
    const stamp = view.getUint32(GATE_JOURNAL.stamp, true);
    const overflow = view.getUint32(GATE_JOURNAL.overflow, true) > 0;
    const result: GameCommandOverlay = { stamp, overflow, rectangles: [], placementCells: [] };
    const i32 = (at: number) => view.getInt32(at, true);
    const rect = (at: number) => ({ x: i32(at), y: i32(at + 4), width: i32(at + 8), height: i32(at + 12) });
    for (let at = GATE_JOURNAL.records; at < GATE_JOURNAL.records + used; at += GATE_JOURNAL.recordSize) {
      const kind = view.getUint32(at, true);
      const arg = (index: number) => view.getUint32(at + 12 + index * 4, true);
      if (kind === YR_JOURNAL_KIND.rectEx) {
        const clip = rect(at + DEREF[0]!),
          shape = rect(at + DEREF[1]!);
        if (!arg(0) || !arg(1) || shape.width < 0 || shape.height < 0) return fail('rectangle');
        result.rectangles.push({ rect: shape, clip, colour: arg(2) & 0xffff });
      } else if (kind === YR_JOURNAL_KIND.shape) {
        if (!arg(2) || !arg(3)) return fail('shape');
        result.placementCells.push({
          frame: i32(at + 12 + 4),
          x: i32(at + DEREF[0]!),
          y: i32(at + DEREF[0]! + 4),
          flags: arg(4),
          clip: rect(at + DEREF[1]!),
        });
      } else return fail('kind');
    }
    // The mirror is an immutable image of one frame boundary, but a live accessor can change under the read.
    const again = memory.bytes(address, GATE_JOURNAL.records);
    const recheck = new DataView(again.buffer, again.byteOffset, again.byteLength);
    if (
      recheck.getUint32(GATE_JOURNAL.stamp, true) !== stamp ||
      recheck.getUint32(GATE_JOURNAL.writePointer, true) !== pointer
    )
      return fail('changed');
    return { overlay: result, status: 'ok' };
  } catch (error) {
    return fail(`error:${error instanceof Error ? error.message : String(error)}`);
  }
}

export function createYrCommandOverlayReader(
  memory: () => GuestMemoryAccessor,
  journal: () => YrJournalRange | null,
): () => YrCommandOverlayRead {
  return () => {
    const range = journal();
    return range ? readYrCommandOverlayStatus(memory(), range) : { overlay: null, status: 'no-range' };
  };
}
