import type { GameCommandOverlay, GameCommandStroke, GameCommandStrokeSource } from '../renderState';
import { GATE_JOURNAL, GATE_JOURNAL_MAGIC } from '../shared/guestGates';
import type { GuestMemoryAccessor } from '../shared/memoryAccessor';
import { YR_JOURNAL_KIND, YR_JOURNAL_SCOPE } from './tacticalPassthrough';

/**
 * Decodes the draw-argument journal that the passthrough gates keep in guest memory (src/games/shared/guestGates.ts,
 * `record`): the leaf arguments of DrawRectEx (drag band), of the PLACE.SHP CC_Draw_Shape calls (placement grid) and
 * of the line and fill primitives issued inside the command-overlay scopes (action, rally and waypoint lines, the
 * selection box of buildings) and the compact marks of the health bars (frame, ticks and pips of DrawHealthBar),
 * exactly as the engine issued them in its last rendered frame. Nothing is inferred from game state here; a malformed
 * journal is unknown (null), never an empty set, so the native drawing is not replaced by silence.
 */
const DEREF = GATE_JOURNAL.derefOffsets;

const S = YR_JOURNAL_SCOPE;
const SCOPE_SOURCE: Readonly<Record<number, { source: GameCommandStrokeSource; rear: boolean }>> = {
  [S.dragBand]: { source: 'drag-band', rear: false },
  [S.placementBefore]: { source: 'placement', rear: true },
  [S.placementAfter]: { source: 'placement', rear: false },
  [S.actionLine]: { source: 'action-line', rear: false },
  [S.foreignActionLine]: { source: 'action-line', rear: false },
  [S.rallyBefore]: { source: 'rally-line', rear: true },
  [S.rallyAfter]: { source: 'rally-line', rear: false },
  [S.waypointBefore]: { source: 'waypoint-line', rear: true },
  [S.waypointAfter]: { source: 'waypoint-line', rear: false },
  [S.bracketRear]: { source: 'selection-box', rear: true },
  // The only id-less scope is TacticalClass's world line outside DrawBehind: the front half of the selection box.
  0: { source: 'selection-box', rear: false },
};
/**
 * Mark shapes by the journal's slot (`globals` order of the mark spec in tacticalPassthrough.ts): PIPS.SHP, then
 * PIPBRD.SHP. Art manifests list their shapes in this order.
 */
export const YR_MARK_SHAPES = ['pips', 'pipbrd'] as const;
/** Coordinates beyond any surface: a record holding them is not a draw call this reader understands. */
const COORDINATE_LIMIT = 1 << 15;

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
    const version = view.getUint32(GATE_JOURNAL.version, true);
    // Version 2 blocks end in a compact mark area that starts at `markBase`.
    const markBase = version === 2 ? view.getUint32(GATE_JOURNAL.markBase, true) - address : size;
    if (
      (version !== 1 && version !== 2) ||
      markBase < GATE_JOURNAL.records + GATE_JOURNAL.recordSize ||
      markBase > size ||
      (size - markBase) % GATE_JOURNAL.markSize
    )
      return fail('header');
    const capacity = Math.floor((markBase - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize);
    if (
      view.getUint32(GATE_JOURNAL.magic, true) !== GATE_JOURNAL_MAGIC ||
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
    const result: GameCommandOverlay = { stamp, overflow, rectangles: [], placementCells: [], strokes: [] };
    const i32 = (at: number) => view.getInt32(at, true);
    const rect = (at: number) => ({ x: i32(at), y: i32(at + 4), width: i32(at + 8), height: i32(at + 12) });
    const sane = (...values: number[]) => values.every((value) => Math.abs(value) < COORDINATE_LIMIT);
    for (let at = GATE_JOURNAL.records; at < GATE_JOURNAL.records + used; at += GATE_JOURNAL.recordSize) {
      const kind = view.getUint32(at, true);
      const arg = (index: number) => view.getUint32(at + 12 + index * 4, true);
      const origin = SCOPE_SOURCE[view.getUint32(at + GATE_JOURNAL.scope, true)] ?? { source: 'other', rear: false };
      /** A line record whose two points were copied into slots 0 and 1; `colourArg` is the packed colour. */
      const line = (pointArg: number, colourArg: number): Extract<GameCommandStroke, { kind: 'line' }> | null => {
        const from = { x: i32(at + DEREF[0]!), y: i32(at + DEREF[0]! + 4) },
          to = { x: i32(at + DEREF[1]!), y: i32(at + DEREF[1]! + 4) };
        if (!arg(pointArg) || !arg(pointArg + 1) || !sane(from.x, from.y, to.x, to.y)) return null;
        return { ...origin, kind: 'line', colour: arg(colourArg) & 0xffff, from, to };
      };
      if (kind === YR_JOURNAL_KIND.line || kind === YR_JOURNAL_KIND.line2) {
        const stroke = line(0, 2);
        if (!stroke) return fail('line');
        result.strokes.push(stroke);
      } else if (kind === YR_JOURNAL_KIND.dashedLine) {
        const stroke = line(0, 2);
        if (!stroke || !arg(3)) return fail('dashed-line');
        const pattern = Array.from({ length: 16 }, (_, index) => view.getUint8(at + DEREF[2]! + index) !== 0);
        result.strokes.push({ ...stroke, dash: { pattern, offset: i32(at + 12 + 4 * 4) } });
      } else if (kind === YR_JOURNAL_KIND.depthLine) {
        const stroke = line(1, 3);
        const clip = rect(at + DEREF[2]!);
        if (!stroke || !arg(0) || clip.width < 0 || clip.height < 0) return fail('depth-line');
        const depth: [number, number] = [i32(at + 12 + 4 * 4), i32(at + 12 + 5 * 4)];
        if (!sane(...depth)) return fail('depth-line');
        result.strokes.push({ ...stroke, clip, depth });
      } else if (kind === YR_JOURNAL_KIND.fillRect) {
        const shape = rect(at + DEREF[0]!);
        if (!arg(0) || shape.width < 0 || shape.height < 0 || !sane(shape.x, shape.y, shape.width, shape.height))
          return fail('fill');
        result.strokes.push({ ...origin, kind: 'fill', colour: arg(1) & 0xffff, rect: shape });
      } else if (kind === YR_JOURNAL_KIND.rectEx) {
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
          ...(origin.source === 'placement' ? { pass: origin.rear ? (0 as const) : (1 as const) } : {}),
        });
      } else return fail('kind');
    }
    let markPointer = 0;
    if (version === 2) {
      markPointer = view.getUint32(GATE_JOURNAL.markPointer, true);
      const usedMarks = markPointer - address - markBase;
      if (usedMarks < 0 || usedMarks % GATE_JOURNAL.markSize || markBase + usedMarks > size) return fail('mark-pointer');
      result.marks = [];
      result.marksFallback = view.getUint32(GATE_JOURNAL.markFallback, true);
      for (let at = markBase; at < markBase + usedMarks; at += GATE_JOURNAL.markSize) {
        const header = view.getUint32(at, true);
        const shape = (header >>> 16) & 0xff;
        const mark = { frame: i32(at + 4), x: i32(at + 8), y: i32(at + 12) };
        if (
          (header & 0xff) !== YR_JOURNAL_KIND.mark ||
          ((header >>> 8) & 0xff) !== YR_JOURNAL_SCOPE.healthBar ||
          shape >= YR_MARK_SHAPES.length ||
          mark.frame < 0 ||
          mark.frame > 0xffff ||
          !sane(mark.x, mark.y)
        )
          return fail('mark');
        const anchor = { x: i32(at + 24), y: i32(at + 28) };
        result.marks.push({
          shape,
          ...mark,
          flags: view.getUint32(at + 16, true),
          owner: view.getUint32(at + 20, true),
          ...(header & (1 << 24) && sane(anchor.x, anchor.y) ? { anchor } : {}),
        });
      }
    }
    // The mirror is an immutable image of one frame boundary, but a live accessor can change under the read.
    const again = memory.bytes(address, GATE_JOURNAL.records);
    const recheck = new DataView(again.buffer, again.byteOffset, again.byteLength);
    if (
      recheck.getUint32(GATE_JOURNAL.stamp, true) !== stamp ||
      recheck.getUint32(GATE_JOURNAL.writePointer, true) !== pointer ||
      (version === 2 && recheck.getUint32(GATE_JOURNAL.markPointer, true) !== markPointer)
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
