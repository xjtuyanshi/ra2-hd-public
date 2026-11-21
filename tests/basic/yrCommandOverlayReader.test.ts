import { describe, expect, it } from 'vitest';
import { GATE_JOURNAL, GATE_JOURNAL_MAGIC } from '../../src/games/shared/guestGates';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import { readYrCommandOverlay, readYrCommandOverlayStatus } from '../../src/games/yr/commandOverlayReader';
import { YR_JOURNAL_BYTES, YR_JOURNAL_KIND, YR_JOURNAL_SCOPE } from '../../src/games/yr/tacticalPassthrough';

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

/** Line-family record: points in slots 0 and 1, optional third block, the enclosing scope id at +116. */
const lineRecord = (
  kind: number,
  scope: number,
  args: number[],
  from: [number, number],
  to: [number, number],
  third: number[] = [],
) =>
  dwords({
    0: kind,
    ...Object.fromEntries(args.map((value, index) => [12 + index * 4, value])),
    68: from[0],
    72: from[1],
    84: to[0],
    88: to[1],
    ...Object.fromEntries(third.map((value, index) => [100 + index * 4, value])),
    116: scope,
  });

describe('YR 命令叠加层参数日志读取', () => {
  it('解码线条类图元：行动线的端点方块与实线、集结线虚线图案与相位、选择框的深度线及其前后归属', () => {
    const P = 0x12f000;
    const memory = journal([
      dwords({
        0: YR_JOURNAL_KIND.fillRect,
        12: P,
        16: 0x0540,
        68: 264,
        72: 284,
        76: 3,
        80: 3,
        116: YR_JOURNAL_SCOPE.actionLine,
      }),
      lineRecord(YR_JOURNAL_KIND.line, YR_JOURNAL_SCOPE.actionLine, [P, P, 0x1_0540], [266, 286], [296, 331]),
      // pattern bytes 01 01 01 01 | 01 00 00 00 | ... as little-endian dwords
      lineRecord(
        YR_JOURNAL_KIND.dashedLine,
        YR_JOURNAL_SCOPE.rallyAfter,
        [P, P, 0xfd7d, 0x843128, -6, 0],
        [536, 346],
        [716, 421],
        [0x01010101, 0x00000001, 0x01010101, 0x00000001],
      ),
      lineRecord(
        YR_JOURNAL_KIND.depthLine,
        YR_JOURNAL_SCOPE.bracketRear,
        [0x886fa0, P, P, 0xffff, -114, -91, 0],
        [549, 149],
        [549, 172],
        [0, 0, 984, 618],
      ),
      lineRecord(
        YR_JOURNAL_KIND.depthLine,
        0,
        [0x886fa0, P, P, 0xffff, -91, -91, 0],
        [519, 277],
        [549, 292],
        [0, 0, 984, 618],
      ),
      lineRecord(YR_JOURNAL_KIND.line2, YR_JOURNAL_SCOPE.waypointBefore, [P, P, 0x07e0, 0], [1, 2], [3, 4]),
      lineRecord(YR_JOURNAL_KIND.line, 99, [P, P, 0], [1, 2], [3, 4]),
    ]);
    const overlay = readYrCommandOverlay(memory, range)!;
    const pattern = [1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0].map(Boolean);
    const clip = { x: 0, y: 0, width: 984, height: 618 };
    expect(overlay.strokes).toEqual([
      {
        source: 'action-line',
        rear: false,
        kind: 'fill',
        colour: 0x0540,
        rect: { x: 264, y: 284, width: 3, height: 3 },
      },
      {
        source: 'action-line',
        rear: false,
        kind: 'line',
        colour: 0x0540,
        from: { x: 266, y: 286 },
        to: { x: 296, y: 331 },
      },
      {
        source: 'rally-line',
        rear: false,
        kind: 'line',
        colour: 0xfd7d,
        from: { x: 536, y: 346 },
        to: { x: 716, y: 421 },
        dash: { pattern, offset: -6 },
      },
      {
        source: 'selection-box',
        rear: true,
        kind: 'line',
        colour: 0xffff,
        from: { x: 549, y: 149 },
        to: { x: 549, y: 172 },
        clip,
        depth: [-114, -91],
      },
      {
        source: 'selection-box',
        rear: false,
        kind: 'line',
        colour: 0xffff,
        from: { x: 519, y: 277 },
        to: { x: 549, y: 292 },
        clip,
        depth: [-91, -91],
      },
      { source: 'waypoint-line', rear: true, kind: 'line', colour: 0x07e0, from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
      { source: 'other', rear: false, kind: 'line', colour: 0, from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
    ]);
  });
  it('线条记录畸形（空指针、越界坐标、负尺寸）一律为未知，而不是丢掉这一条', () => {
    const P = 0x12f000;
    const S = YR_JOURNAL_SCOPE.actionLine;
    expect(
      readYrCommandOverlayStatus(journal([lineRecord(YR_JOURNAL_KIND.line, S, [0, P, 1], [1, 2], [3, 4])]), range)
        .status,
    ).toBe('line');
    expect(
      readYrCommandOverlayStatus(journal([lineRecord(YR_JOURNAL_KIND.line, S, [P, P, 1], [1, 2], [1 << 20, 4])]), range)
        .status,
    ).toBe('line');
    expect(
      readYrCommandOverlayStatus(
        journal([lineRecord(YR_JOURNAL_KIND.dashedLine, S, [P, P, 1, 0, 0, 0], [1, 2], [3, 4])]),
        range,
      ).status,
    ).toBe('dashed-line');
    expect(
      readYrCommandOverlayStatus(
        journal([lineRecord(YR_JOURNAL_KIND.depthLine, S, [P, P, P, 1, 0, 0, 0], [1, 2], [3, 4], [0, 0, -1, 5])]),
        range,
      ).status,
    ).toBe('depth-line');
    expect(
      readYrCommandOverlayStatus(
        journal([dwords({ 0: YR_JOURNAL_KIND.fillRect, 12: P, 68: 1, 72: 1, 76: -3, 80: 3 })]),
        range,
      ).status,
    ).toBe('fill');
  });
  it('建造网格的两遍绘制按作用域区分先后', () => {
    const cell = (scope: number) => {
      const record = cellRecord(0, 297, 209, 0x20600);
      record[116 / 4] = scope;
      return record;
    };
    const overlay = readYrCommandOverlay(
      journal([cell(YR_JOURNAL_SCOPE.placementBefore), cell(YR_JOURNAL_SCOPE.placementAfter)]),
      range,
    )!;
    expect(overlay.placementCells.map((entry) => entry.pass)).toEqual([0, 1]);
  });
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
      strokes: [],
    });
  });
  it('空日志是已知的空集合；溢出标记原样给出', () => {
    expect(readYrCommandOverlay(journal([]), range)).toMatchObject({
      rectangles: [],
      placementCells: [],
      strokes: [],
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
