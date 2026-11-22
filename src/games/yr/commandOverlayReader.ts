import type {
  GameCommandBuildingGhost,
  GameCommandGlyph,
  GameCommandMarkGroup,
  GameCommandOverlay,
  GameCommandRect,
  GameCommandStroke,
  GameCommandStrokeSource,
  GameCommandTextLine,
} from '../renderState';
import { GATE_JOURNAL, GATE_JOURNAL_MAGIC, GATE_NO_ANCHOR } from '../shared/guestGates';
import type { GuestMemoryAccessor } from '../shared/memoryAccessor';
import { YR_STATE_LIMITS, YR_STATE_OFFSETS, YR_STATE_VTABLES, isPlausiblePointer } from './stateReader';
import { YR_JOURNAL_KIND, YR_JOURNAL_SCOPE } from './tacticalPassthrough';

/**
 * Decodes the draw-argument journal that the passthrough gates keep in guest memory (src/games/shared/guestGates.ts,
 * `record`): the leaf arguments of DrawRectEx / DrawRect (drag band, waypoint nodes, label outlines), of the PLACE.SHP
 * and BuildingClass::DrawPlacement CC_Draw_Shape calls (placement grid and building ghost), of the line and fill
 * primitives issued inside the command-overlay scopes (action, rally, waypoint and mind-control lines, the selection
 * box of buildings, control-group and primary-factory label backgrounds), of BitFont::BlitString (control-group digits
 * and primary-factory labels decoded from the engine's own active BitFont glyph table), and the compact marks of
 * health bars, unit pips, rank chevrons and waypoint badges, exactly as the engine issued them in its last rendered
 * frame. Nothing is inferred from game state here; a malformed journal is unknown (null), never an empty set, so the
 * native drawing is not replaced by silence.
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
  [S.planningBefore]: { source: 'waypoint-line', rear: false },
  [S.planningNodes]: { source: 'waypoint-line', rear: false },
  [S.planningHover]: { source: 'waypoint-line', rear: false },
  [S.bracketRear]: { source: 'selection-box', rear: true },
  [S.unitPips]: { source: 'control-group', rear: false },
  [S.primaryLabel]: { source: 'primary-label', rear: false },
  [S.mindControlLine]: { source: 'mind-control-line', rear: false },
  [S.timer]: { source: 'timer', rear: false },
  [S.message]: { source: 'message', rear: false },
  [S.tacticalBanner]: { source: 'tactical-text', rear: false },
  [S.beaconText]: { source: 'beacon', rear: false },
  // The only id-less scope is TacticalClass's world line outside DrawBehind: the front half of the selection box.
  0: { source: 'selection-box', rear: false },
};

const MARK_SCOPE_GROUP: Readonly<Record<number, GameCommandMarkGroup>> = {
  [S.healthBar]: 'health-bar',
  [S.unitPips]: 'unit-pips',
  [S.veterancy]: 'veterancy',
  [S.waypointBefore]: 'waypoint',
  [S.waypointAfter]: 'waypoint',
  [S.planningBefore]: 'waypoint',
  [S.planningNodes]: 'waypoint',
  [S.planningHover]: 'waypoint',
};

/**
 * Mark shapes by the journal's slot (`globals` order of the mark spec in tacticalPassthrough.ts): PIPS.SHP,
 * PIPBRD.SHP, PIPS2.SHP, and the two MOUSE.SHA globals used for planning and waypoint badges.
 */
export const YR_MARK_SHAPES = ['pips', 'pipbrd', 'pips2', 'cursor', 'cursor2'] as const;
/** Coordinates beyond any surface: a record holding them is not a draw call this reader understands. */
const COORDINATE_LIMIT = 1 << 15;
/** BitFont vtable at 0x433895 (`mov dword ptr [esi], 0x7E3A78`). */
export const YR_BITFONT_VTABLE = 0x007e_3a78;
/** Global active BitFont* instance written by 0x434AF3 (`mov [0x89C4D0], eax`). */
export const YR_BITFONT_GLOBAL = 0x0089_c4d0;

export interface YrJournalRange {
  readonly address: number;
  readonly size: number;
}

export type YrCommandOverlayRead = { overlay: GameCommandOverlay; status: 'ok' } | { overlay: null; status: string };

function unpackAnchor(packed: number): { x: number; y: number } | undefined {
  if (packed >>> 0 === GATE_NO_ANCHOR) return undefined;
  const x = (packed << 16) >> 16;
  const y = packed >> 16;
  return Math.abs(x) < COORDINATE_LIMIT && Math.abs(y) < COORDINATE_LIMIT ? { x, y } : undefined;
}

function inByteBounds(memory: GuestMemoryAccessor, pointer: number, span: number): boolean {
  return Number.isInteger(pointer) && pointer >= YR_STATE_LIMITS.minPointer && pointer + span <= memory.size;
}

/**
 * Decode a single UTF-16 string record using the BitFont instance passed at `fontPtr` (0x434B90 -> 0x434500 ->
 * 0x434120). Reads the font's own 1-bit glyph bitmaps from guest memory so every language (including Chinese `主要`)
 * uses the game's exact pixels. Returns null when the font or any referenced glyph page is unavailable or malformed.
 */
function decodeBitFontText(
  memory: GuestMemoryAccessor,
  fontPtr: number,
  codepoints: readonly number[],
  startX: number,
  startY: number,
  foreColor: number,
  tabWidth: number,
  charSpacing: number,
  useClip: boolean,
  clipBounds: { minX: number; minY: number; maxX: number; maxY: number },
  wrapWidth = 0,
  alignFlags = 0,
): {
  text: string;
  colour: number;
  clip?: GameCommandRect;
  glyphs: GameCommandGlyph[];
  lines: GameCommandTextLine[];
} | null {
  if (!isPlausiblePointer(memory, fontPtr, 0x44)) return null;
  if (memory.isRangeAvailable?.(fontPtr, 0x44) === false) return null;
  if (memory.u32(fontPtr) !== YR_BITFONT_VTABLE) return null;
  const setPtr = memory.u32(fontPtr + 0x04);
  if (!isPlausiblePointer(memory, setPtr, 0x24)) return null;
  if (memory.isRangeAvailable?.(setPtr, 0x24) === false) return null;
  const rowPitch = memory.i32(fontPtr + 0x18);
  const height = memory.i32(setPtr + 0x08);
  const glyphCount = memory.i32(setPtr + 0x10);
  const stride = memory.i32(setPtr + 0x14);
  const indexTable = memory.u32(setPtr + 0x18);
  const dataBase = memory.u32(setPtr + 0x1c);
  const fallbackRec = memory.u32(fontPtr + 0x08);
  if (
    rowPitch < 1 ||
    rowPitch > 4 ||
    height < 1 ||
    height > 32 ||
    glyphCount < 1 ||
    glyphCount > 65536 ||
    stride < 1 + rowPitch * height ||
    stride > 256 ||
    !inByteBounds(memory, indexTable, 0x20000) ||
    !inByteBounds(memory, dataBase, glyphCount * stride)
  )
    return null;
  if (memory.isRangeAvailable?.(indexTable, 0x20000) === false) return null;

  const hasClip =
    useClip && (clipBounds.minX !== 0 || clipBounds.minY !== 0 || clipBounds.maxX !== 0 || clipBounds.maxY !== 0);
  const clip: GameCommandRect | undefined = hasClip
    ? {
        x: clipBounds.minX,
        y: clipBounds.minY,
        width: Math.max(0, clipBounds.maxX - clipBounds.minX),
        height: Math.max(0, clipBounds.maxY - clipBounds.minY),
      }
    : undefined;
  if (clip && (clip.width < 0 || clip.height < 0)) return null;

  const recLen = 1 + rowPitch * height;
  interface ParsedChar {
    cp: number;
    width: number;
    rows: number[] | null;
  }
  const parsed: ParsedChar[] = [];
  let text = '';
  for (const cp of codepoints) {
    text += String.fromCharCode(cp);
    if (cp === 0x0d || cp === 0x0a || cp === 0x09) {
      parsed.push({ cp, width: 0, rows: null });
      continue;
    }
    const indexBytes = memory.bytes(indexTable + cp * 2, 2);
    if (indexBytes.length !== 2) return null;
    const glyphIndex = indexBytes[0]! | (indexBytes[1]! << 8);
    let recPtr = 0;
    if (glyphIndex > 0) {
      if (glyphIndex > glyphCount) return null;
      recPtr = dataBase + (glyphIndex - 1) * stride;
    } else if (fallbackRec && inByteBounds(memory, fallbackRec, recLen)) {
      recPtr = fallbackRec;
    } else {
      parsed.push({ cp, width: 0, rows: null });
      continue;
    }
    if (memory.isRangeAvailable?.(recPtr, recLen) === false) return null;
    const rec = memory.bytes(recPtr, recLen);
    if (rec.length !== recLen) return null;
    const width = rec[0]!;
    if (width > rowPitch * 8) return null;
    let rows: number[] | null = null;
    if (width > 0) {
      rows = [];
      for (let ry = 0; ry < height; ry++) {
        let mask = 0;
        const rowStart = 1 + ry * rowPitch;
        for (let rx = 0; rx < width; rx++) {
          const byte = rec[rowStart + (rx >> 3)]!;
          if (byte & (0x80 >> (rx & 7))) mask |= 1 << rx;
        }
        rows.push(mask >>> 0);
      }
    }
    parsed.push({ cp, width, rows });
  }

  const glyphs: GameCommandGlyph[] = [];
  const lines: GameCommandTextLine[] = [];
  const emitLine = (slice: readonly ParsedChar[], lineY: number) => {
    let relX = 0;
    let lineText = '';
    const placed: { x: number; width: number; rows: number[] }[] = [];
    for (const item of slice) {
      lineText += String.fromCharCode(item.cp);
      if (item.cp === 0x09) {
        if (tabWidth > 0) {
          const next = relX + tabWidth;
          const rem = next % tabWidth;
          relX = next - (rem < 0 ? rem + tabWidth : rem);
        }
        continue;
      }
      if (item.rows && item.width > 0) placed.push({ x: relX, width: item.width, rows: item.rows });
      relX += item.width + charSpacing;
    }
    const lineWidth = Math.max(0, slice.length ? relX - charSpacing : 0);
    let lineX = startX;
    if (wrapWidth > 0) {
      if (alignFlags & 1) lineX = startX + ((wrapWidth - lineWidth) >> 1);
      else if (alignFlags & 2) lineX = startX + (wrapWidth - lineWidth);
    }
    for (const g of placed) {
      glyphs.push({ x: lineX + g.x, y: lineY, width: g.width, height, rows: g.rows });
    }
    if (lineText.length > 0) {
      lines.push({ text: lineText, x: lineX, y: lineY, width: lineWidth, height });
    }
  };

  if (wrapWidth <= 0) {
    // 0x434500 ignores CR/LF without advancing Y; emit as a single horizontal run.
    emitLine(
      parsed.filter((p) => p.cp !== 0x0d && p.cp !== 0x0a),
      startY,
    );
  } else {
    let lineY = startY;
    let idx = 0;
    while (idx < parsed.length) {
      if (parsed[idx]!.cp === 0x0d || parsed[idx]!.cp === 0x0a) {
        if (parsed[idx]!.cp === 0x0d && parsed[idx + 1]?.cp === 0x0a) idx += 2;
        else idx++;
        lineY += height + 1;
        continue;
      }
      let end = idx;
      let widthSoFar = 0;
      let lastSpace = -1;
      while (end < parsed.length && parsed[end]!.cp !== 0x0d && parsed[end]!.cp !== 0x0a) {
        const ch = parsed[end]!;
        const adv = ch.cp === 0x09 ? Math.max(0, tabWidth) : ch.width + charSpacing;
        if (end > idx && widthSoFar + ch.width > wrapWidth) {
          if (lastSpace >= idx) end = lastSpace;
          break;
        }
        if (ch.cp === 0x20) lastSpace = end;
        widthSoFar += adv;
        end++;
      }
      emitLine(parsed.slice(idx, end), lineY);
      lineY += height + 1;
      idx = end;
      if (idx < parsed.length && parsed[idx]!.cp === 0x20) idx++;
    }
  }
  return { text, colour: foreColor & 0xffff, ...(clip ? { clip } : {}), glyphs, lines };
}

function readAsciiId(memory: GuestMemoryAccessor, address: number, maxLength: number): string | null {
  const bytes = memory.bytes(address, maxLength);
  if (bytes.length < maxLength) return null;
  let end = 0;
  while (end < maxLength && bytes[end] !== 0) {
    const ch = bytes[end]!;
    if (ch < 0x20 || ch > 0x7e) return null;
    end++;
  }
  return end > 0 && end < maxLength ? String.fromCharCode(...bytes.subarray(0, end)) : null;
}

function decodeBuildingGhost(
  memory: GuestMemoryAccessor,
  ownerPtr: number,
  frame: number,
  x: number,
  y: number,
  flags: number,
  clip: GameCommandRect,
): GameCommandBuildingGhost | null {
  if (!isPlausiblePointer(memory, ownerPtr, 0x528)) return null;
  if (memory.isRangeAvailable?.(ownerPtr, 0x528) === false) return null;
  if (memory.u32(ownerPtr) !== YR_STATE_VTABLES.building) return null;
  const typePtr = memory.u32(ownerPtr + YR_STATE_OFFSETS.buildingType);
  if (!isPlausiblePointer(memory, typePtr, YR_STATE_OFFSETS.typeId + 25)) return null;
  if (memory.isRangeAvailable?.(typePtr, YR_STATE_OFFSETS.typeId + 25) === false) return null;
  if (memory.u32(typePtr) !== YR_STATE_VTABLES.buildingType) return null;
  const type = readAsciiId(memory, typePtr + YR_STATE_OFFSETS.typeId, 25);
  if (!type) return null;
  const housePtr = memory.u32(ownerPtr + YR_STATE_OFFSETS.owner);
  let house = -1;
  let colorIndex = 0;
  if (housePtr && isPlausiblePointer(memory, housePtr, YR_STATE_OFFSETS.houseArrayIndex + 4)) {
    if (memory.isRangeAvailable?.(housePtr, YR_STATE_OFFSETS.houseArrayIndex + 4) === false) return null;
    const idx = memory.i32(housePtr + YR_STATE_OFFSETS.houseArrayIndex);
    if (idx >= 0 && idx < YR_STATE_LIMITS.houses) {
      house = idx;
      if (
        isPlausiblePointer(memory, housePtr, YR_STATE_OFFSETS.houseColorScheme + 4) &&
        memory.isRangeAvailable?.(housePtr + YR_STATE_OFFSETS.houseColorScheme, 4) !== false
      ) {
        const scheme = memory.i32(housePtr + YR_STATE_OFFSETS.houseColorScheme);
        if (scheme >= 0 && scheme < 256) colorIndex = scheme;
      }
    }
  }
  return { type, house, colorIndex, frame, x, y, flags, clip };
}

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
    const ghostSeen = new Set<string>();
    const i32 = (at: number) => view.getInt32(at, true);
    const rect = (at: number) => ({ x: i32(at), y: i32(at + 4), width: i32(at + 8), height: i32(at + 12) });
    const sane = (...values: number[]) => values.every((value) => Math.abs(value) < COORDINATE_LIMIT);
    for (let at = GATE_JOURNAL.records; at < GATE_JOURNAL.records + used; at += GATE_JOURNAL.recordSize) {
      const kind = view.getUint32(at, true);
      const arg = (index: number) => view.getUint32(at + 12 + index * 4, true);
      const scopeId = view.getUint32(at + GATE_JOURNAL.scope, true);
      const origin = SCOPE_SOURCE[scopeId] ?? { source: 'other' as const, rear: false };
      const owner = view.getUint32(at + GATE_JOURNAL.owner, true);
      const anchor = unpackAnchor(view.getUint32(at + GATE_JOURNAL.anchor, true));
      const contextMeta = {
        ...(owner ? { owner } : {}),
        ...(anchor ? { anchor } : {}),
      };
      /** A line record whose two points were copied into slots 0 and 1; `colourArg` is the packed colour. */
      const line = (pointArg: number, colourArg: number): Extract<GameCommandStroke, { kind: 'line' }> | null => {
        const from = { x: i32(at + DEREF[0]!), y: i32(at + DEREF[0]! + 4) },
          to = { x: i32(at + DEREF[1]!), y: i32(at + DEREF[1]! + 4) };
        if (!arg(pointArg) || !arg(pointArg + 1) || !sane(from.x, from.y, to.x, to.y)) return null;
        return { ...origin, ...contextMeta, kind: 'line', colour: arg(colourArg) & 0xffff, from, to };
      };
      if (kind === YR_JOURNAL_KIND.line || kind === YR_JOURNAL_KIND.line2) {
        const stroke = line(0, 2);
        if (!stroke) return fail('line');
        result.strokes.push(stroke);
      } else if (kind === YR_JOURNAL_KIND.dashedLine || kind === YR_JOURNAL_KIND.dashedLine0) {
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
        result.strokes.push({ ...origin, ...contextMeta, kind: 'fill', colour: arg(1) & 0xffff, rect: shape });
      } else if (kind === YR_JOURNAL_KIND.fillRectEx) {
        const clip = rect(at + DEREF[0]!),
          shape = rect(at + DEREF[1]!);
        if (
          !arg(0) ||
          !arg(1) ||
          clip.width < 0 ||
          clip.height < 0 ||
          shape.width < 0 ||
          shape.height < 0 ||
          !sane(shape.x, shape.y, shape.width, shape.height)
        )
          return fail('fill-ex');
        result.strokes.push({ ...origin, ...contextMeta, kind: 'fill', colour: arg(2) & 0xffff, rect: shape, clip });
      } else if (kind === YR_JOURNAL_KIND.fillRectTrans) {
        const shape = rect(at + DEREF[0]!);
        if (
          !arg(0) ||
          !arg(1) ||
          shape.width < 0 ||
          shape.height < 0 ||
          !sane(shape.x, shape.y, shape.width, shape.height)
        )
          return fail('fill-trans');
        const r = view.getUint8(at + DEREF[1]!),
          g = view.getUint8(at + DEREF[1]! + 1),
          b = view.getUint8(at + DEREF[1]! + 2);
        const colour = (((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)) & 0xffff;
        const opacity = Math.max(0, Math.min(100, i32(at + 12 + 2 * 4))) / 100;
        result.strokes.push({
          ...origin,
          ...contextMeta,
          kind: 'fill',
          colour,
          rect: shape,
          ...(opacity < 1 ? { alpha: opacity } : {}),
        });
      } else if (kind === YR_JOURNAL_KIND.rect) {
        const shape = rect(at + DEREF[0]!);
        if (!arg(0) || shape.width < 0 || shape.height < 0 || !sane(shape.x, shape.y, shape.width, shape.height))
          return fail('rect');
        result.strokes.push({ ...origin, ...contextMeta, kind: 'rect', colour: arg(1) & 0xffff, rect: shape });
      } else if (kind === YR_JOURNAL_KIND.rectEx) {
        const clip = rect(at + DEREF[0]!),
          shape = rect(at + DEREF[1]!);
        if (!arg(0) || !arg(1) || shape.width < 0 || shape.height < 0) return fail('rectangle');
        if (scopeId === 0 || scopeId === S.dragBand) {
          result.rectangles.push({ rect: shape, clip, colour: arg(2) & 0xffff });
        } else {
          if (!sane(shape.x, shape.y, shape.width, shape.height)) return fail('rectangle');
          result.strokes.push({ ...origin, ...contextMeta, kind: 'rect', colour: arg(2) & 0xffff, rect: shape, clip });
        }
      } else if (kind === YR_JOURNAL_KIND.shape) {
        if (!arg(2) || !arg(3)) return fail('shape');
        const frame = i32(at + 12 + 4),
          x = i32(at + DEREF[0]!),
          y = i32(at + DEREF[0]! + 4),
          flags = arg(4),
          clip = rect(at + DEREF[1]!);
        if (scopeId === S.buildingGhost) {
          if (frame < 0 || frame > 0xffff || clip.width < 0 || clip.height < 0 || !sane(x, y)) return fail('ghost');
          const dedupKey = `${owner}:${frame}:${x}:${y}:${flags}:${clip.x}:${clip.y}:${clip.width}:${clip.height}`;
          if (!ghostSeen.has(dedupKey)) {
            ghostSeen.add(dedupKey);
            const ghost = decodeBuildingGhost(memory, owner, frame, x, y, flags, clip);
            if (!ghost) return fail('ghost');
            (result.buildingGhost ??= []).push(ghost);
          }
        } else {
          result.placementCells.push({
            frame,
            x,
            y,
            flags,
            clip,
            ...(origin.source === 'placement' ? { pass: origin.rear ? (0 as const) : (1 as const) } : {}),
          });
        }
      } else if (kind === YR_JOURNAL_KIND.text || kind === YR_JOURNAL_KIND.textWrapped) {
        const isWrapped = kind === YR_JOURNAL_KIND.textWrapped;
        const fontPtr = arg(0),
          wcharPtr = arg(2),
          x = i32(at + 12 + 3 * 4),
          y = i32(at + 12 + 4 * 4);
        if (!fontPtr || !wcharPtr || !sane(x, y)) return fail('text');
        const inlineOffset = isWrapped ? 48 : 40;
        const inlineMax = isWrapped ? 10 : 14;
        const maxCharsArg = isWrapped ? 0 : i32(at + 12 + 5 * 4);
        const wrapWidth = isWrapped ? Math.max(1, i32(at + 12 + 5 * 4)) : 0;
        const alignFlags = isWrapped ? view.getUint8(at + 12 + 8 * 4) : 0;
        const foreColor = view.getUint16(at + DEREF[0]!, true);
        const tabWidth = i32(at + DEREF[0]! + 4);
        const charSpacing = i32(at + DEREF[0]! + 8);
        const clipBounds = {
          minX: i32(at + DEREF[1]!),
          minY: i32(at + DEREF[1]! + 4),
          maxX: i32(at + DEREF[1]! + 8),
          maxY: i32(at + DEREF[1]! + 12),
        };
        const useClip = view.getUint8(at + DEREF[2]! + 1) !== 0;

        const codepoints: number[] = [];
        let terminated = false;
        for (let c = 0; c < inlineMax; c++) {
          const cp = view.getUint16(at + inlineOffset + c * 2, true);
          if (!cp) {
            terminated = true;
            break;
          }
          codepoints.push(cp);
        }
        while (
          !terminated &&
          at + GATE_JOURNAL.recordSize < GATE_JOURNAL.records + used &&
          view.getUint32(at + GATE_JOURNAL.recordSize, true) === YR_JOURNAL_KIND.textMore
        ) {
          at += GATE_JOURNAL.recordSize;
          const charsPerCont = (GATE_JOURNAL.recordSize - 4) / 2;
          for (let c = 0; c < charsPerCont; c++) {
            const cp = view.getUint16(at + 4 + c * 2, true);
            if (!cp) {
              terminated = true;
              break;
            }
            codepoints.push(cp);
          }
        }
        if (!isWrapped && maxCharsArg > 0 && codepoints.length > maxCharsArg) {
          codepoints.length = maxCharsArg;
        }
        const decoded = decodeBitFontText(
          memory,
          fontPtr,
          codepoints,
          x,
          y,
          foreColor,
          tabWidth,
          charSpacing,
          useClip,
          clipBounds,
          wrapWidth,
          alignFlags,
        );
        if (!decoded) return fail('font');
        (result.texts ??= []).push({
          source: origin.source,
          ...contextMeta,
          ...decoded,
        });
      } else if (kind === YR_JOURNAL_KIND.textMore) {
        return fail('text-more');
      } else return fail('kind');
    }
    let markPointer = 0;
    if (version === 2) {
      markPointer = view.getUint32(GATE_JOURNAL.markPointer, true);
      const usedMarks = markPointer - address - markBase;
      if (usedMarks < 0 || usedMarks % GATE_JOURNAL.markSize || markBase + usedMarks > size)
        return fail('mark-pointer');
      result.marks = [];
      result.marksFallback = view.getUint32(GATE_JOURNAL.markFallback, true);
      for (let at = markBase; at < markBase + usedMarks; at += GATE_JOURNAL.markSize) {
        const header = view.getUint32(at, true);
        const scopeId = (header >>> 8) & 0xff;
        const group = MARK_SCOPE_GROUP[scopeId];
        const shape = (header >>> 16) & 0xff;
        const mark = { frame: i32(at + 4), x: i32(at + 8), y: i32(at + 12) };
        if (
          (header & 0xff) !== YR_JOURNAL_KIND.mark ||
          !group ||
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
          ...(group === 'health-bar' ? {} : { group }),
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
