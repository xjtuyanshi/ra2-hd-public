import { describe, expect, it } from 'vitest';
import { GATE_JOURNAL, GATE_JOURNAL_MAGIC, GATE_NO_ANCHOR } from '../../src/games/shared/guestGates';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import {
  YR_BITFONT_VTABLE,
  YR_MARK_SHAPES,
  readYrCommandOverlay,
  readYrCommandOverlayStatus,
} from '../../src/games/yr/commandOverlayReader';
import { YR_STATE_OFFSETS, YR_STATE_VTABLES } from '../../src/games/yr/stateReader';
import { YR_JOURNAL_BYTES, YR_JOURNAL_KIND, YR_JOURNAL_SCOPE } from '../../src/games/yr/tacticalPassthrough';

const BASE = 0x20000;
const range = { address: BASE, size: YR_JOURNAL_BYTES };

const MARK_BYTES = 0x10000;
const MARK_BASE = YR_JOURNAL_BYTES - MARK_BYTES;
interface MarkOptions {
  marks: number[][];
  fallback?: number;
  markSkew?: number;
}

function journal(
  records: number[][],
  options: { stamp?: number; overflow?: number; pointerSkew?: number; v2?: MarkOptions } = {},
) {
  const bytes = new Uint8Array(BASE + YR_JOURNAL_BYTES);
  const view = new DataView(bytes.buffer);
  const capacity = Math.floor(
    ((options.v2 ? MARK_BASE : YR_JOURNAL_BYTES) - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize,
  );
  view.setUint32(BASE + GATE_JOURNAL.magic, GATE_JOURNAL_MAGIC, true);
  view.setUint32(BASE + GATE_JOURNAL.version, options.v2 ? 2 : 1, true);
  if (options.v2) {
    view.setUint32(BASE + GATE_JOURNAL.markBase, BASE + MARK_BASE, true);
    view.setUint32(BASE + GATE_JOURNAL.markFallback, options.v2.fallback ?? 0, true);
    view.setUint32(
      BASE + GATE_JOURNAL.markPointer,
      BASE + MARK_BASE + options.v2.marks.length * GATE_JOURNAL.markSize + (options.v2.markSkew ?? 0),
      true,
    );
    options.v2.marks.forEach((mark, i) =>
      mark.forEach((value, j) => view.setInt32(BASE + MARK_BASE + i * GATE_JOURNAL.markSize + j * 4, value, true)),
    );
  }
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
  out[GATE_JOURNAL.anchor / 4] = GATE_NO_ANCHOR;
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
  it('血条标记（第 2 版日志的紧凑区）：形状槽、帧号、位置、标志、所属对象与锚点原样解码', () => {
    const header = (slot: number, anchor: boolean) =>
      YR_JOURNAL_KIND.mark | (YR_JOURNAL_SCOPE.healthBar << 8) | (slot << 16) | (anchor ? 1 << 24 : 0);
    const marks = [
      [header(1, true), 0, 636, 178, 0xe00, 0x17c4_d1c0, 635, 204],
      [header(0, true), 16, 620, 179, 0x600, 0x17c4_d1c0, 635, 204],
      [header(0, false), 2, -12, 40, 0x600, 0x17e6_2ee0, 0x7fff_ffff, 5],
    ];
    const read = readYrCommandOverlayStatus(
      journal([rectRecord([1, 2, 3, 4], 0xffff)], { v2: { marks, fallback: 4 } }),
      range,
    );
    expect(read.status).toBe('ok');
    expect(read.overlay!.rectangles).toHaveLength(1);
    expect(read.overlay!.marksFallback).toBe(4);
    expect(read.overlay!.marks).toEqual([
      { shape: 1, frame: 0, x: 636, y: 178, flags: 0xe00, owner: 0x17c4_d1c0, anchor: { x: 635, y: 204 } },
      { shape: 0, frame: 16, x: 620, y: 179, flags: 0x600, owner: 0x17c4_d1c0, anchor: { x: 635, y: 204 } },
      { shape: 0, frame: 2, x: -12, y: 40, flags: 0x600, owner: 0x17e6_2ee0 },
    ]);
    // A version 2 journal without marks is a known empty list; a version 1 journal has no list at all.
    expect(readYrCommandOverlay(journal([], { v2: { marks: [] } }), range)?.marks).toEqual([]);
    expect(readYrCommandOverlay(journal([]), range)?.marks).toBeUndefined();
    // Unknown slot, foreign scope, wild coordinates or a torn pointer: unknown, never a partial list.
    const status = (v2: MarkOptions) => readYrCommandOverlayStatus(journal([], { v2 }), range).status;
    expect(status({ marks: [[header(YR_MARK_SHAPES.length, true), 0, 1, 1, 0, 1, 1, 1]] })).toBe('mark');
    expect(status({ marks: [[YR_JOURNAL_KIND.mark | (3 << 8), 0, 1, 1, 0, 1, 1, 1]] })).toBe('mark');
    expect(status({ marks: [[header(0, true), 16, 1 << 20, 1, 0, 1, 1, 1]] })).toBe('mark');
    expect(status({ marks: [[header(0, true), -1, 1, 1, 0, 1, 1, 1]] })).toBe('mark');
    expect(status({ marks: [], markSkew: 4 })).toBe('mark-pointer');
    expect(status({ marks: [], markSkew: -GATE_JOURNAL.markSize })).toBe('mark-pointer');
  });
  it('解码控制组与主要建筑的 BitFont 文本、边框矩形、心灵控制裁剪方块、老兵与乘客弹药标记组及建造虚影去重', () => {
    const extra = 0x10_0000;
    const bytes = new Uint8Array(BASE + YR_JOURNAL_BYTES + extra);
    const view = new DataView(bytes.buffer);
    // Fake BitFont at 0x80000, FontSet at 0x80100, index table at 0x81000 (0x20000 bytes), glyph data at 0xA2000.
    const FONT = BASE + YR_JOURNAL_BYTES + 0x1000;
    const SET = FONT + 0x100;
    const INDEX = FONT + 0x1000;
    const DATA = INDEX + 0x20000;
    view.setUint32(FONT + 0x00, YR_BITFONT_VTABLE, true);
    view.setUint32(FONT + 0x04, SET, true);
    view.setInt32(FONT + 0x18, 2, true); // rowPitch = 2 (up to 16 px wide)
    view.setInt32(SET + 0x04, 2, true);
    view.setInt32(SET + 0x08, 3, true); // height = 3
    view.setInt32(SET + 0x10, 2, true); // glyphCount = 2
    view.setInt32(SET + 0x14, 7, true); // stride = 1 + 2 * 3 = 7
    view.setUint32(SET + 0x18, INDEX, true);
    view.setUint32(SET + 0x1c, DATA, true);
    // Glyph 1 = '主' (U+4E3B), width 10, rows: 0x80 0x00, 0xFF 0xC0, 0x20 0x00
    view.setUint16(INDEX + 0x4e3b * 2, 1, true);
    bytes.set([10, 0x80, 0x00, 0xff, 0xc0, 0x20, 0x00], DATA);
    // Glyph 2 = '要' (U+8981), width 9, rows: 0x7F 0x80, 0x10 0x00, 0x40 0x80
    view.setUint16(INDEX + 0x8981 * 2, 2, true);
    bytes.set([9, 0x7f, 0x80, 0x10, 0x00, 0x40, 0x80], DATA + 7);
    // Fake PendingObject BuildingClass at DATA + 0x1000, BuildingTypeClass at DATA + 0x2000, HouseClass at DATA + 0x4000
    const BLDG = DATA + 0x1000;
    const BTYPE = DATA + 0x2000;
    const HOUSE = DATA + 0x4000;
    view.setUint32(BLDG, YR_STATE_VTABLES.building, true);
    view.setUint32(BLDG + YR_STATE_OFFSETS.buildingType, BTYPE, true);
    view.setUint32(BLDG + YR_STATE_OFFSETS.owner, HOUSE, true);
    view.setUint32(BTYPE, YR_STATE_VTABLES.buildingType, true);
    'GAPOWR'.split('').forEach((ch, idx) => (bytes[BTYPE + YR_STATE_OFFSETS.typeId + idx] = ch.charCodeAt(0)));
    view.setInt32(HOUSE + YR_STATE_OFFSETS.houseArrayIndex, 2, true);
    view.setInt32(HOUSE + YR_STATE_OFFSETS.houseColorScheme, 5, true);

    const packedAnchor = (410 & 0xffff) | (-12 << 16);
    const textRec = dwords({
      0: YR_JOURNAL_KIND.text,
      12: FONT,
      16: 0x887314,
      20: 0x120000,
      24: 412,
      28: 198,
      32: 0,
      36: 0,
      // wideString at +40: '主' (0x4E3B), '要' (0x8981), NUL
      40: 0x4e3b | (0x8981 << 16),
      44: 0,
      // slot 0 (+68): foreColor 0xf800, tabWidth 0, charSpacing 1
      68: 0xf800,
      72: 0,
      76: 1,
      // slot 1 (+84): clip minX=0, minY=0, maxX=984, maxY=618
      84: 0,
      88: 0,
      92: 984,
      96: 618,
      // slot 2 (+100): byte +1 = useClip = 1
      100: 0x0100,
      116: YR_JOURNAL_SCOPE.primaryLabel,
      120: BLDG,
      124: packedAnchor,
    });
    const rectOutline = dwords({
      0: YR_JOURNAL_KIND.rect,
      12: 0x120000,
      16: 0xffe0,
      68: 410,
      72: 196,
      76: 24,
      80: 14,
      116: YR_JOURNAL_SCOPE.unitPips,
      120: 0x17c4_d1c0,
      124: packedAnchor,
    });
    const mcSquare = dwords({
      0: YR_JOURNAL_KIND.fillRectEx,
      12: 0x886fa0,
      16: 0x120000,
      20: 0xf81f,
      68: 0,
      72: 0,
      76: 984,
      80: 618,
      84: 300,
      88: 250,
      92: 3,
      96: 3,
      116: YR_JOURNAL_SCOPE.mindControlLine,
      120: 0x17c4_d1c0,
    });
    const ghostSlice = () =>
      dwords({
        0: YR_JOURNAL_KIND.shape,
        16: 0,
        20: 0x1111,
        24: 0x2222,
        28: 0x604,
        68: 500,
        72: 320,
        84: 440,
        88: 260,
        92: 120,
        96: 60,
        116: YR_JOURNAL_SCOPE.buildingGhost,
        120: BLDG,
      });
    const records = [textRec, rectOutline, mcSquare, ghostSlice(), ghostSlice()];
    const markHeader = (scope: number, slot: number) => YR_JOURNAL_KIND.mark | (scope << 8) | (slot << 16) | (1 << 24);
    const marks = [
      [markHeader(YR_JOURNAL_SCOPE.unitPips, 2), 1, 405, 210, 0x600, 0x17c4_d1c0, 410, 204],
      [markHeader(YR_JOURNAL_SCOPE.veterancy, 0), 15, 420, 212, 0xe00, 0x17c4_d1c0, 410, 204],
      [markHeader(YR_JOURNAL_SCOPE.planningNodes, 3), 76, 520, 340, 0x400, 0, 0, 0],
    ];
    const capacity = Math.floor((MARK_BASE - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize);
    view.setUint32(BASE + GATE_JOURNAL.magic, GATE_JOURNAL_MAGIC, true);
    view.setUint32(BASE + GATE_JOURNAL.version, 2, true);
    view.setUint32(BASE + GATE_JOURNAL.markBase, BASE + MARK_BASE, true);
    view.setUint32(BASE + GATE_JOURNAL.markPointer, BASE + MARK_BASE + marks.length * GATE_JOURNAL.markSize, true);
    view.setUint32(BASE + GATE_JOURNAL.recordBytes, GATE_JOURNAL.recordSize, true);
    view.setUint32(BASE + GATE_JOURNAL.capacity, capacity, true);
    view.setUint32(BASE + GATE_JOURNAL.stamp, 11, true);
    view.setUint32(
      BASE + GATE_JOURNAL.writePointer,
      BASE + GATE_JOURNAL.records + records.length * GATE_JOURNAL.recordSize,
      true,
    );
    records.forEach((rec, i) =>
      rec.forEach((v, j) => view.setInt32(BASE + GATE_JOURNAL.records + i * GATE_JOURNAL.recordSize + j * 4, v, true)),
    );
    marks.forEach((m, i) =>
      m.forEach((v, j) => view.setInt32(BASE + MARK_BASE + i * GATE_JOURNAL.markSize + j * 4, v, true)),
    );

    const read = readYrCommandOverlayStatus(createByteViewAccessor(bytes), range);
    expect(read.status).toBe('ok');
    const overlay = read.overlay!;
    expect(overlay.texts).toHaveLength(1);
    expect(overlay.texts![0]).toMatchObject({
      source: 'primary-label',
      owner: BLDG,
      anchor: { x: 410, y: -12 },
      text: '主要',
      colour: 0xf800,
      clip: { x: 0, y: 0, width: 984, height: 618 },
    });
    expect(overlay.texts![0]!.glyphs).toEqual([
      { x: 412, y: 198, width: 10, height: 3, rows: [1, 0x3ff, 4] },
      { x: 423, y: 198, width: 9, height: 3, rows: [0x1fe, 8, 0x102] },
    ]);
    expect(overlay.strokes).toEqual([
      {
        source: 'control-group',
        rear: false,
        owner: 0x17c4_d1c0,
        anchor: { x: 410, y: -12 },
        kind: 'rect',
        colour: 0xffe0,
        rect: { x: 410, y: 196, width: 24, height: 14 },
      },
      {
        source: 'mind-control-line',
        rear: false,
        owner: 0x17c4_d1c0,
        kind: 'fill',
        colour: 0xf81f,
        rect: { x: 300, y: 250, width: 3, height: 3 },
        clip: { x: 0, y: 0, width: 984, height: 618 },
      },
    ]);
    // Duplicate pass-0 and pass-1 ghost slices collapse to one slice.
    expect(overlay.buildingGhost).toEqual([
      {
        type: 'GAPOWR',
        house: 2,
        colorIndex: 5,
        frame: 0,
        x: 500,
        y: 320,
        flags: 0x604,
        clip: { x: 440, y: 260, width: 120, height: 60 },
      },
    ]);
    expect(overlay.marks?.map((m) => [m.group, m.shape, m.frame])).toEqual([
      ['unit-pips', 2, 1],
      ['veterancy', 0, 15],
      ['waypoint', 3, 76],
    ]);
  });

  it('解码倒计时与消息的长字符串续块、打字机字符数截断、半透明底框及信标自动换行', () => {
    const extra = 0x10_0000;
    const bytes = new Uint8Array(BASE + YR_JOURNAL_BYTES + extra);
    const view = new DataView(bytes.buffer);
    const FONT = BASE + YR_JOURNAL_BYTES + 0x1000;
    const SET = FONT + 0x100;
    const INDEX = FONT + 0x1000;
    const DATA = INDEX + 0x20000;
    view.setUint32(FONT + 0x00, YR_BITFONT_VTABLE, true);
    view.setUint32(FONT + 0x04, SET, true);
    view.setInt32(FONT + 0x18, 2, true);
    view.setInt32(SET + 0x04, 2, true);
    view.setInt32(SET + 0x08, 12, true);
    view.setInt32(SET + 0x10, 4, true);
    view.setInt32(SET + 0x14, 25, true);
    view.setUint32(SET + 0x18, INDEX, true);
    view.setUint32(SET + 0x1c, DATA, true);
    // Space (width 4, empty), ASCII letter (width 6, solid), ':' (width 4, solid), CJK (width 12, solid).
    bytes[DATA] = 4;
    bytes[DATA + 25] = 6;
    bytes[DATA + 26] = 0xfc;
    bytes[DATA + 50] = 4;
    bytes[DATA + 51] = 0xf0;
    bytes[DATA + 75] = 12;
    bytes[DATA + 76] = 0xff;
    bytes[DATA + 77] = 0xf0;
    view.setUint16(INDEX + 0x20 * 2, 1, true);
    for (let ch = 0x30; ch <= 0x7a; ch++) view.setUint16(INDEX + ch * 2, ch === 0x3a ? 3 : 2, true);
    for (const cp of [0x95ea, 0x7535, 0x98ce, 0x66b4, 0xff1a]) view.setUint16(INDEX + cp * 2, 4, true);

    const longMsg = 'Lightning Storm Ready: 05:00'; // 28 chars (> 14 inline limit)
    const msgRec = dwords({
      0: YR_JOURNAL_KIND.text,
      12: FONT,
      16: 0x887314,
      20: 0x120000,
      24: 8,
      28: 10,
      32: 21, // maxCharsArg = 21 -> slices to "Lightning Storm Ready" (teleprinter reveal)
      36: 0,
      68: 0x07e0,
      72: 0,
      76: 1,
      116: YR_JOURNAL_SCOPE.message,
    });
    const msgRecBytes = new Uint8Array(GATE_JOURNAL.recordSize);
    const msgView = new DataView(msgRecBytes.buffer);
    msgRec.forEach((v, idx) => msgView.setInt32(idx * 4, v, true));
    for (let i = 0; i < 14; i++) msgView.setUint16(40 + i * 2, longMsg.charCodeAt(i), true);

    const contBytes = new Uint8Array(GATE_JOURNAL.recordSize);
    const contView = new DataView(contBytes.buffer);
    contView.setUint32(0, YR_JOURNAL_KIND.textMore, true);
    for (let i = 14; i < longMsg.length; i++) contView.setUint16(4 + (i - 14) * 2, longMsg.charCodeAt(i), true);

    const transFill = dwords({
      0: YR_JOURNAL_KIND.fillRectTrans,
      12: 0x120000,
      16: 0x120010,
      20: 60,
      68: 7,
      72: 9,
      76: 150,
      80: 14,
      84: 0x0000_0000,
      116: YR_JOURNAL_SCOPE.message,
    });
    const timerRec = dwords({
      0: YR_JOURNAL_KIND.text,
      12: FONT,
      16: 0x88731c,
      20: 0x120020,
      24: 900,
      28: 580,
      32: 0,
      36: 0,
      40: 0x95ea | (0x7535 << 16),
      44: 0x98ce | (0x66b4 << 16),
      48: 0xff1a | (0x0020 << 16),
      68: 0xffe0,
      72: 0,
      76: 1,
      116: YR_JOURNAL_SCOPE.timer,
    });
    const wrappedBeacon = dwords({
      0: YR_JOURNAL_KIND.textWrapped,
      12: FONT,
      16: 0x88731c,
      20: 0x120040,
      24: 300,
      28: 220,
      32: 44, // wrapWidth = 44 px -> wraps "Attack Here" (6*6 + 5*1 = 41 px for "Attack") onto two lines
      36: 40,
      40: 0,
      44: 0,
      68: 0xffff,
      72: 0,
      76: 1,
      116: YR_JOURNAL_SCOPE.beaconText,
    });
    const wrapBytes = new Uint8Array(GATE_JOURNAL.recordSize);
    const wrapView = new DataView(wrapBytes.buffer);
    wrappedBeacon.forEach((v, idx) => wrapView.setInt32(idx * 4, v, true));
    const beaconStr = 'Attack Here';
    for (let i = 0; i < 10; i++) wrapView.setUint16(48 + i * 2, beaconStr.charCodeAt(i), true);
    const wrapCont = new Uint8Array(GATE_JOURNAL.recordSize);
    const wrapContView = new DataView(wrapCont.buffer);
    wrapContView.setUint32(0, YR_JOURNAL_KIND.textMore, true);
    wrapContView.setUint16(4, beaconStr.charCodeAt(10), true);

    const rawRecords = [
      new Uint8Array(new Int32Array(transFill).buffer),
      msgRecBytes,
      contBytes,
      new Uint8Array(new Int32Array(timerRec).buffer),
      wrapBytes,
      wrapCont,
    ];
    const capacity = Math.floor((MARK_BASE - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize);
    view.setUint32(BASE + GATE_JOURNAL.magic, GATE_JOURNAL_MAGIC, true);
    view.setUint32(BASE + GATE_JOURNAL.version, 2, true);
    view.setUint32(BASE + GATE_JOURNAL.markBase, BASE + MARK_BASE, true);
    view.setUint32(BASE + GATE_JOURNAL.markPointer, BASE + MARK_BASE, true);
    view.setUint32(BASE + GATE_JOURNAL.recordBytes, GATE_JOURNAL.recordSize, true);
    view.setUint32(BASE + GATE_JOURNAL.capacity, capacity, true);
    view.setUint32(BASE + GATE_JOURNAL.stamp, 19, true);
    view.setUint32(
      BASE + GATE_JOURNAL.writePointer,
      BASE + GATE_JOURNAL.records + rawRecords.length * GATE_JOURNAL.recordSize,
      true,
    );
    rawRecords.forEach((rec, i) => bytes.set(rec, BASE + GATE_JOURNAL.records + i * GATE_JOURNAL.recordSize));

    const read = readYrCommandOverlayStatus(createByteViewAccessor(bytes), range);
    expect(read.status).toBe('ok');
    expect(read.overlay!.strokes).toEqual([
      {
        source: 'message',
        rear: false,
        kind: 'fill',
        colour: 0,
        rect: { x: 7, y: 9, width: 150, height: 14 },
        alpha: 0.6,
      },
    ]);
    expect(read.overlay!.texts?.map((t) => [t.source, t.text, t.lines?.map((l) => l.text)])).toEqual([
      ['message', 'Lightning Storm Ready', ['Lightning Storm Ready']],
      ['timer', '闪电风暴： ', ['闪电风暴： ']],
      ['beacon', 'Attack Here', ['Attack', 'Here']],
    ]);

    // A stray continuation record without a preceding text record is rejected.
    expect(readYrCommandOverlayStatus(journal([dwords({ 0: YR_JOURNAL_KIND.textMore })]), range).status).toBe(
      'text-more',
    );
  });
});
