import { describe, expect, it } from 'vitest';
import { GATE_JOURNAL, GATE_JOURNAL_MAGIC } from '../../src/games/shared/guestGates';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import { readYrCommandOverlay, readYrCommandOverlayStatus } from '../../src/games/yr/commandOverlayReader';
import { YR_JOURNAL_BYTES, YR_JOURNAL_KIND } from '../../src/games/yr/tacticalPassthrough';

const BASE = 0x20000;
const range = { address: BASE, size: YR_JOURNAL_BYTES };

function journal(records: number[][], options: { stamp?: number; overflow?: number; pointerSkew?: number } = {}) {
  const bytes = new Uint8Array(BASE + YR_JOURNAL_BYTES);
  const view = new DataView(bytes.buffer);
  const capacity = Math.floor((YR_JOURNAL_BYTES - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize);
  view.setUint32(BASE + GATE_JOURNAL.magic, GATE_JOURNAL_MAGIC, true);
  view.setUint32(BASE + GATE_JOURNAL.version, 1, true);
  view.setUint32(BASE + GATE_JOURNAL.recordBytes, GATE_JOURNAL.recordSize, true);
  view.setUint32(BASE + GATE_JOURNAL.capacity, capacity, true);
  view.setUint32(BASE + GATE_JOURNAL.stamp, options.stamp ?? 7, true);
  view.setUint32(BASE + GATE_JOURNAL.overflow, options.overflow ?? 0, true);
  view.setUint32(
    BASE + GATE_JOURNAL.writePointer,
    BASE + GATE_JOURNAL.records + records.length * GATE_JOURNAL.recordSize + (options.pointerSkew ?? 0),
    true,
  );
  records.forEach((record, i) =>
    record.forEach((value, j) =>
      view.setInt32(BASE + GATE_JOURNAL.records + i * GATE_JOURNAL.recordSize + j * 4, value, true),
    ),
  );
  return createByteViewAccessor(bytes);
}

const dwords = (parts: Record<number, number>) => {
  const out = new Array(32).fill(0);
  for (const [at, value] of Object.entries(parts)) out[Number(at) / 4] = value;
  return out;
};
const rectRecord = (rect: number[], colour: number) =>
  dwords({
    0: YR_JOURNAL_KIND.rectEx,
    12: 0x886fa0,
    16: 0x1234,
    20: colour,
    68: 0,
    72: 0,
    76: 984,
    80: 618,
    84: rect[0]!,
    88: rect[1]!,
    92: rect[2]!,
    96: rect[3]!,
  });
const cellRecord = (frame: number, x: number, y: number, flags: number) =>
  dwords({
    0: YR_JOURNAL_KIND.shape,
    12: 0x1000,
    16: frame,
    20: 0x1111,
    24: 0x2222,
    28: flags,
    68: x,
    72: y,
    84: 0,
    88: 0,
    92: 984,
    96: 618,
  });

describe('YR 命令叠加层参数日志读取', () => {
  it('解码拖选框与建造网格单元，原样保留颜色、帧号与标志', () => {
    const memory = journal([
      rectRecord([380, 40, 141, 101], 0xffff),
      cellRecord(0, 297, 209, 0x20600),
      cellRecord(2, 267, 224, 0x10600),
    ]);
    expect(readYrCommandOverlay(memory, range)).toEqual({
      stamp: 7,
      overflow: false,
      rectangles: [
        {
          rect: { x: 380, y: 40, width: 141, height: 101 },
          clip: { x: 0, y: 0, width: 984, height: 618 },
          colour: 0xffff,
        },
      ],
      placementCells: [
        { frame: 0, x: 297, y: 209, flags: 0x20600, clip: { x: 0, y: 0, width: 984, height: 618 } },
        { frame: 2, x: 267, y: 224, flags: 0x10600, clip: { x: 0, y: 0, width: 984, height: 618 } },
      ],
    });
  });
  it('空日志是已知的空集合；溢出标记原样给出', () => {
    expect(readYrCommandOverlay(journal([]), range)).toMatchObject({
      rectangles: [],
      placementCells: [],
      overflow: false,
    });
    expect(readYrCommandOverlay(journal([], { overflow: 3 }), range)?.overflow).toBe(true);
  });
  it('头部、指针、记录种类或空指针参数异常时为未知（带原因），不当作空集合', () => {
    const ok = journal([cellRecord(0, 1, 2, 3)]);
    expect(readYrCommandOverlayStatus(ok, range).status).toBe('ok');
    expect(readYrCommandOverlayStatus(journal([], { pointerSkew: 4 }), range).status).toBe('pointer');
    expect(readYrCommandOverlayStatus(journal([dwords({ 0: 99 })]), range)).toEqual({ overlay: null, status: 'kind' });
    expect(readYrCommandOverlayStatus(journal([dwords({ 0: YR_JOURNAL_KIND.shape })]), range).status).toBe('shape');
    expect(readYrCommandOverlayStatus(journal([dwords({ 0: YR_JOURNAL_KIND.rectEx })]), range).status).toBe(
      'rectangle',
    );
    expect(
      readYrCommandOverlayStatus(createByteViewAccessor(new Uint8Array(BASE + YR_JOURNAL_BYTES)), range).status,
    ).toBe('header');
    expect(readYrCommandOverlayStatus(ok, { address: BASE + 1, size: YR_JOURNAL_BYTES }).status).toBe('range');
  });
});
