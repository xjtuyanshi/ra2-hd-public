import { describe, expect, it } from 'vitest';
import {
  GATE_DATA,
  GATE_JOURNAL,
  GuestGateBuilder,
  writeGateSwitches,
  type GateRecordSpec,
  type GateSpec,
} from '../../../src/games/shared/guestGates';
import { HYPERCALL_THREAD_CURRENT } from '../../../src/vm86/pe';
import { finish, le32, PROGRAM, withGuestMachine, type GuestMachine } from '../../helpers/guestMachine';

/**
 * Real-v86 check of the compact mark journal: a "shape primitive" (5 stack arguments: shape, frame, point pointer,
 * unused, flags; 5-byte prologue) is called three times from a "bar" routine that keeps its object in esi and the
 * object's screen point in edi, as the game's health-bar routine does. The main program reaches the bar through an
 * outer call site (scope gate) and an inner one (optionally an unscope gate).
 */
const PRIM = PROGRAM + 0x1100;
const BAR = PROGRAM + 0x1200;
const OUTER = PROGRAM + 0x1300;
const VARS = 0x0030_1000;
const V = { blits: VARS, esp0: VARS + 4, esp1: VARS + 8, esi: VARS + 12, edi: VARS + 16, ebx: VARS + 20 };
const POINT = VARS + 0x100;
const ANCHOR = VARS + 0x110;
const GLOBALS = { filter: VARS + 0x120, pips: VARS + 0x124, border: VARS + 0x128 };
const GATE_PAGE = 0x0050_0000;
const GATE_CODE = 0x0050_1000;
const JOURNAL = 0x0051_0000;
const JOURNAL_SIZE = 0x1000;
const MAIN_THREAD = { currentAddress: HYPERCALL_THREAD_CURRENT, owner: 0 } as const;
const call = (from: number, to: number) => [0xe8, ...le32(to - (from + 5))];
const SHAPES = { filter: 0x0abc_0001, pips: 0x0abc_0002, border: 0x0abc_0003, other: 0x0abc_0004 };
const OWNER = 0x00c0_ffee;

function program(machine: GuestMachine, shape: number, edi: number): { outerSite: number; innerSite: number } {
  // prim(shape, frame, point, unused, flags): count, return 0x5678 (ret 0x14), preserving ebx/ebp
  machine.code(PRIM, [
    0x83,
    0xec,
    0x10,
    0x53,
    0x55,
    0xff,
    0x05,
    ...le32(V.blits),
    0x5d,
    0x5b,
    0x83,
    0xc4,
    0x10,
    0xb8,
    ...le32(0x5678),
    0xc2,
    0x14,
    0x00,
  ]);
  // bar(): push esi; push edi; esi = OWNER; edi = anchor pointer; three calls with ecx/edx set; restore
  const bar: number[] = [0x56, 0x57, 0xbe, ...le32(OWNER), 0xbf, ...le32(edi)];
  for (let i = 0; i < 3; i++) {
    bar.push(0xb9, ...le32(0x1111_0000 + i), 0xba, ...le32(0x2222_0000 + i));
    // push flags; push 0; push &POINT; push frame; push shape
    bar.push(0x68, ...le32(0x600 + i), 0x6a, 0x00, 0x68, ...le32(POINT), 0x6a, 16 + i, 0x68, ...le32(shape));
    bar.push(...call(BAR + bar.length, PRIM));
  }
  bar.push(0x5f, 0x5e, 0xc3);
  machine.code(BAR, bar);
  const innerSite = OUTER;
  machine.code(OUTER, [...call(innerSite, BAR), 0xc3]);
  machine.write(GLOBALS.filter, SHAPES.filter);
  machine.write(GLOBALS.pips, SHAPES.pips);
  machine.write(GLOBALS.border, SHAPES.border);
  machine.write(POINT, 620);
  machine.write(POINT + 4, 179);
  machine.write(ANCHOR, 635);
  machine.write(ANCHOR + 4, 204);
  const main: number[] = [
    0x89,
    0x25,
    ...le32(V.esp0),
    0xbe,
    ...le32(0x5a5a_0001),
    0xbf,
    ...le32(0x5a5a_0002),
    0xbb,
    ...le32(0x5a5a_0003),
  ];
  const outerSite = PROGRAM + main.length;
  main.push(...call(outerSite, OUTER));
  main.push(
    0x89,
    0x25,
    ...le32(V.esp1),
    0x89,
    0x35,
    ...le32(V.esi),
    0x89,
    0x3d,
    ...le32(V.edi),
    0x89,
    0x1d,
    ...le32(V.ebx),
  );
  main.push(...finish);
  machine.code(PROGRAM, main);
  return { outerSite, innerSite };
}

const SPEC: GateRecordSpec = {
  id: 2,
  args: 5,
  deref: [{ arg: 2, dwords: 2, slot: 0 }],
  shapeFilter: { arg: 0, address: GLOBALS.filter },
  marks: { id: 8, scope: 11, arg: 0, globals: [GLOBALS.pips, GLOBALS.border], frameArg: 1, pointArg: 2, flagsArg: 4 },
};

async function run(
  options: {
    shape?: number;
    scope?: number;
    inner?: GateSpec['action'];
    markBytes?: number;
    edi?: number;
    switches?: string[];
  } = {},
) {
  let result!: {
    observed: Record<string, number>;
    records: number;
    marks: number[][];
    header: Record<string, number>;
    depth: number;
  };
  await withGuestMachine(async (machine) => {
    const { outerSite, innerSite } = program(machine, options.shape ?? SHAPES.pips, options.edi ?? ANCHOR);
    const markBytes = options.markBytes ?? 0x400;
    const builder = new GuestGateBuilder(machine.memory, GATE_PAGE, GATE_CODE, GATE_CODE + 0x1000, {
      thread: MAIN_THREAD,
      journal: { address: JOURNAL, size: JOURNAL_SIZE, markBytes },
    });
    builder.addGate({
      name: 'wrap',
      site: { kind: 'call', address: outerSite, target: OUTER },
      action: { kind: 'scope', id: options.scope ?? 11 },
    });
    if (options.inner)
      builder.addGate({ name: 'inner', site: { kind: 'call', address: innerSite, target: BAR }, action: options.inner });
    builder.addGate({
      name: 'prim',
      site: { kind: 'entry', address: PRIM, prologue: [0x83, 0xec, 0x10, 0x53, 0x55] },
      action: { kind: 'blit', returnBytes: 0x14, returnValue: 1, record: SPEC },
    });
    const installed = builder.install();
    if (!installed.ok) throw new Error(installed.reason);
    writeGateSwitches(
      machine.memory,
      installed.gates,
      options.switches ?? ['wrap', 'inner', 'prim', 'overlay:record'],
    );
    await machine.run();
    const view = (address: number, bytes: number) => {
      const raw = machine.memory.read_memory(address, bytes);
      return new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    };
    const header = view(JOURNAL, GATE_JOURNAL.records);
    const markBase = header.getUint32(GATE_JOURNAL.markBase, true);
    const count = (header.getUint32(GATE_JOURNAL.markPointer, true) - markBase) / GATE_JOURNAL.markSize;
    const marks = Array.from({ length: count }, (_, i) => {
      const mark = view(markBase + i * GATE_JOURNAL.markSize, GATE_JOURNAL.markSize);
      return Array.from({ length: GATE_JOURNAL.markSize / 4 }, (_, j) => mark.getUint32(j * 4, true));
    });
    result = {
      observed: Object.fromEntries(Object.entries(V).map(([name, address]) => [name, machine.read(address)])),
      records:
        (header.getUint32(GATE_JOURNAL.writePointer, true) - (JOURNAL + GATE_JOURNAL.records)) /
        GATE_JOURNAL.recordSize,
      marks,
      header: {
        version: header.getUint32(GATE_JOURNAL.version, true),
        capacity: header.getUint32(GATE_JOURNAL.capacity, true),
        markBase,
        markLimit: header.getUint32(GATE_JOURNAL.markLimit, true),
        fallback: header.getUint32(GATE_JOURNAL.markFallback, true),
      },
      depth: machine.read(GATE_PAGE + GATE_DATA.depth),
    };
  });
  return result;
}

describe('紧凑标记日志闸门（真实 v86）', () => {
  it('血条作用域内的标记形状：不绘制，记下帧、位置、标志、esi 对象与 edi 锚点；调用者寄存器与栈不变', async () => {
    const r = await run();
    expect(r.header).toMatchObject({
      version: 2,
      capacity: Math.floor((JOURNAL_SIZE - 0x400 - GATE_JOURNAL.records) / GATE_JOURNAL.recordSize),
      markBase: JOURNAL + JOURNAL_SIZE - 0x400,
      markLimit: JOURNAL + JOURNAL_SIZE - GATE_JOURNAL.markSize,
      fallback: 0,
    });
    expect(r.observed.blits).toBe(0);
    expect(r.records).toBe(0);
    expect(r.marks).toHaveLength(3);
    // header: id 8, scope 11, slot 0, anchor bit
    expect(r.marks[0]).toEqual([0x0100_0b08, 16, 620, 179, 0x600, OWNER, 635, 204]);
    expect(r.marks[2]!.slice(0, 5)).toEqual([0x0100_0b08, 18, 620, 179, 0x602]);
    expect(r.observed.esp1).toBe(r.observed.esp0);
    expect(r.observed).toMatchObject({ esi: 0x5a5a_0001, edi: 0x5a5a_0002, ebx: 0x5a5a_0003 });
    expect(r.depth).toBe(0);
  });
  it('第二个全局对应槽位 1；edi 不像指针时不带锚点', async () => {
    const border = await run({ shape: SHAPES.border, edi: 0x1234 });
    expect(border.marks).toHaveLength(3);
    expect(border.marks[0]!.slice(0, 6)).toEqual([0x0001_0b08, 16, 620, 179, 0x600, OWNER]);
    expect(border.observed.blits).toBe(0);
  });
  it('形状过滤命中的仍走普通记录；其他形状、其他作用域、开关关闭时照原样绘制', async () => {
    const generic = await run({ shape: SHAPES.filter });
    expect([generic.records, generic.marks.length, generic.observed.blits]).toEqual([3, 0, 0]);
    const other = await run({ shape: SHAPES.other });
    expect([other.records, other.marks.length, other.observed.blits]).toEqual([0, 0, 3]);
    const scope = await run({ scope: 9 });
    expect([scope.records, scope.marks.length, scope.observed.blits]).toEqual([0, 0, 3]);
    const off = await run({ switches: ['wrap', 'prim'] });
    expect([off.marks.length, off.observed.blits]).toEqual([0, 3]);
    for (const r of [other, scope, off]) {
      expect(r.observed.esp1).toBe(r.observed.esp0);
      expect(r.observed).toMatchObject({ esi: 0x5a5a_0001, edi: 0x5a5a_0002, ebx: 0x5a5a_0003 });
    }
  });
  it('标记区写满后其余照原样绘制并计入 fallback，不丢失也不越界', async () => {
    const r = await run({ markBytes: 2 * GATE_JOURNAL.markSize });
    expect(r.marks).toHaveLength(2);
    expect(r.observed.blits).toBe(1);
    expect(r.header.fallback).toBe(1);
    expect(r.observed.esp1).toBe(r.observed.esp0);
    expect(r.observed).toMatchObject({ esi: 0x5a5a_0001, edi: 0x5a5a_0002, ebx: 0x5a5a_0003 });
  });
  it('unscope 包住的被调函数在作用域外：照原样绘制，返回后作用域恢复、最终深度为零', async () => {
    const r = await run({ inner: { kind: 'unscope' } });
    expect([r.marks.length, r.observed.blits]).toEqual([0, 3]);
    expect(r.depth).toBe(0);
    expect(r.observed.esp1).toBe(r.observed.esp0);
  });
  it('elseUnscope 作用域：开关关闭时临时退出外层作用域照原样绘制，开关打开时按 context 记录对象与锚点', async () => {
    const runElseUnscope = async (switches: string[]) => {
      let blits = 0;
      let depth = 0;
      let count = 0;
      let m0Bytes: Uint8Array<ArrayBufferLike> = new Uint8Array(GATE_JOURNAL.markSize);
      await withGuestMachine(async (machine) => {
        const { outerSite } = program(machine, SHAPES.pips, 0);
        // Rebuild BAR ending in ret 4 (1 stack arg: &ANCHOR)
        const bar: number[] = [0x56, 0x57];
        for (let i = 0; i < 3; i++) {
          bar.push(0x68, ...le32(0x600 + i), 0x6a, 0x00, 0x68, ...le32(POINT), 0x6a, 16 + i, 0x68, ...le32(SHAPES.pips));
          bar.push(...call(BAR + bar.length, PRIM));
        }
        bar.push(0x5f, 0x5e, 0xc2, 0x04, 0x00);
        machine.code(BAR, bar);
        const outerCode: number[] = [0xb9, ...le32(0xdead_beef), 0x68, ...le32(ANCHOR)];
        const customInner = OUTER + outerCode.length;
        outerCode.push(...call(customInner, BAR), 0xc3);
        machine.code(OUTER, outerCode);

        const builder = new GuestGateBuilder(machine.memory, GATE_PAGE, GATE_CODE, GATE_CODE + 0x1000, {
          thread: MAIN_THREAD,
          journal: { address: JOURNAL, size: JOURNAL_SIZE, markBytes: 0x400 },
        });
        builder.addGate({
          name: 'wrap',
          site: { kind: 'call', address: outerSite, target: OUTER },
          action: { kind: 'scope', id: 11 },
        });
        builder.addGate({
          name: 'inner',
          site: { kind: 'call', address: customInner, target: BAR },
          action: { kind: 'scope', id: 12, context: { owner: 'ecx', anchorArg: 0 }, elseUnscope: true },
        });
        builder.addGate({
          name: 'prim',
          site: { kind: 'entry', address: PRIM, prologue: [0x83, 0xec, 0x10, 0x53, 0x55] },
          action: {
            kind: 'blit',
            returnBytes: 0x14,
            returnValue: 1,
            record: {
              ...SPEC,
              marks: {
                id: 8,
                scopes: [
                  { scope: 11, source: 'registers' },
                  { scope: 12, source: 'context', switch: 'inner:marks' },
                ],
                arg: 0,
                globals: [GLOBALS.pips, GLOBALS.border],
                frameArg: 1,
                pointArg: 2,
                flagsArg: 4,
              },
            },
          },
        });
        const installed = builder.install();
        if (!installed.ok) throw new Error(installed.reason);
        writeGateSwitches(machine.memory, installed.gates, switches);
        await machine.run();
        blits = machine.read(V.blits);
        depth = machine.read(GATE_PAGE + GATE_DATA.depth);
        const headerRaw = machine.memory.read_memory(JOURNAL, GATE_JOURNAL.records);
        const header = new DataView(headerRaw.buffer, headerRaw.byteOffset, headerRaw.byteLength);
        const markBase = header.getUint32(GATE_JOURNAL.markBase, true);
        count = (header.getUint32(GATE_JOURNAL.markPointer, true) - markBase) / GATE_JOURNAL.markSize;
        if (count > 0) m0Bytes = machine.memory.read_memory(markBase, GATE_JOURNAL.markSize);
      });
      return { blits, depth, count, m0: new DataView(m0Bytes.buffer, m0Bytes.byteOffset, m0Bytes.byteLength) };
    };

    // 1) inner off -> elseUnscope clears outer scope 11, so BAR draws natively instead of recording under scope 11!
    const off = await runElseUnscope(['wrap', 'prim', 'overlay:record']);
    expect([off.count, off.blits, off.depth]).toEqual([0, 3, 0]);

    // 2) inner on & inner:marks on -> records 3 marks under scope 12 with context owner 0xdead_beef and ANCHOR (635, 204)
    const on = await runElseUnscope(['wrap', 'inner', 'inner:marks', 'prim', 'overlay:record']);
    expect([on.count, on.blits, on.depth]).toEqual([3, 0, 0]);
    expect(on.m0.getUint32(0, true)).toBe(0x0100_0c08);
    expect(on.m0.getUint32(20, true)).toBe(0xdead_beef);
    expect(on.m0.getInt32(24, true)).toBe(635);
    expect(on.m0.getInt32(28, true)).toBe(204);
  });
});
