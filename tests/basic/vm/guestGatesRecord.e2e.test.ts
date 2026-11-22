import { describe, expect, it } from 'vitest';
import {
  GATE_DATA,
  GATE_JOURNAL,
  GATE_JOURNAL_MAGIC,
  GATE_NO_ANCHOR,
  GuestGateBuilder,
  writeGateSwitches,
  type GateRecordSpec,
  type GateSpec,
} from '../../../src/games/shared/guestGates';
import { HYPERCALL_THREAD_CURRENT } from '../../../src/vm86/pe';
import { finish, le32, PROGRAM, withGuestMachine, type GuestMachine } from '../../helpers/guestMachine';

/**
 * Real-v86 check of the argument journal: a "primitive" (stdcall, 4 stack arguments, 5-byte prologue) is called three
 * times from a "pass" that the main program reaches through a call site carrying a `scope` or `suppress` gate.
 */
const PRIM = PROGRAM + 0x1100;
const PASS = PROGRAM + 0x1200;
const VARS = 0x0030_1000;
const V = { blits: VARS, esp0: VARS + 4, esp1: VARS + 8, esi: VARS + 12, edi: VARS + 16, ebx: VARS + 20 };
const RECT = VARS + 0x100;
const SHAPE_GLOBAL = VARS + 0x120;
const GATE_PAGE = 0x0050_0000;
const GATE_CODE = 0x0050_1000;
const JOURNAL = 0x0051_0000;
const MAIN_THREAD = { currentAddress: HYPERCALL_THREAD_CURRENT, owner: 0 } as const;
const call = (from: number, to: number) => [0xe8, ...le32(to - (from + 5))];
const SHAPE = 0x0abc_0def;

function program(machine: GuestMachine): { passSite: number } {
  // prim(a0, a1, a2, a3): count, return 0x5678 (ret 0x10), preserving ebx/ebp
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
    0x10,
    0x00,
  ]);
  // pass(): three calls with ecx/edx set; args (shape, &RECT, 0xDEAD, 0)
  const pass: number[] = [];
  for (let i = 0; i < 3; i++) {
    pass.push(0xb9, ...le32(0x1111_0000 + i), 0xba, ...le32(0x2222_0000 + i));
    pass.push(0x6a, 0x00, 0x68, ...le32(0xdead), 0x68, ...le32(RECT), 0x68, ...le32(SHAPE));
    pass.push(...call(PASS + pass.length, PRIM));
  }
  pass.push(0xc3);
  machine.code(PASS, pass);
  machine.write(SHAPE_GLOBAL, SHAPE);
  [10, 20, 30, 40].forEach((value, i) => machine.write(RECT + i * 4, value));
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
  const passSite = PROGRAM + main.length;
  main.push(...call(passSite, PASS));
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
  return { passSite };
}

const SPEC: GateRecordSpec = {
  id: 7,
  args: 4,
  deref: [
    { arg: 1, dwords: 4, slot: 0 },
    { arg: 3, dwords: 2, slot: 1 },
  ],
};

async function run(options: {
  wrap?: GateSpec['action'];
  spec?: GateRecordSpec;
  switches?: string[];
  journalSize?: number;
  shapeGlobal?: number;
}) {
  let result!: {
    observed: Record<string, number>;
    records: number[][];
    header: Record<string, number>;
    depth: number;
  };
  await withGuestMachine(async (machine) => {
    const { passSite } = program(machine);
    if (options.shapeGlobal !== undefined) machine.write(SHAPE_GLOBAL, options.shapeGlobal);
    const size = options.journalSize ?? 0x1000;
    const builder = new GuestGateBuilder(machine.memory, GATE_PAGE, GATE_CODE, GATE_CODE + 0x1000, {
      thread: MAIN_THREAD,
      journal: { address: JOURNAL, size },
    });
    builder.addGate({
      name: 'wrap',
      site: { kind: 'call', address: passSite, target: PASS },
      action: options.wrap ?? { kind: 'scope' },
    });
    const spec = options.spec ?? { ...SPEC, shapeFilter: { arg: 0, address: SHAPE_GLOBAL } };
    builder.addGate({
      name: 'prim',
      site: { kind: 'entry', address: PRIM, prologue: [0x83, 0xec, 0x10, 0x53, 0x55] },
      action: { kind: 'blit', returnBytes: 0x10, returnValue: 1, record: spec },
    });
    const installed = builder.install();
    if (!installed.ok) throw new Error(installed.reason);
    writeGateSwitches(machine.memory, installed.gates, options.switches ?? ['wrap', 'prim', 'overlay:record']);
    await machine.run();
    const view = (address: number, bytes: number) => {
      const raw = machine.memory.read_memory(address, bytes);
      return new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    };
    const header = view(JOURNAL, GATE_JOURNAL.records);
    const pointer = header.getUint32(GATE_JOURNAL.writePointer, true);
    const count = (pointer - (JOURNAL + GATE_JOURNAL.records)) / GATE_JOURNAL.recordSize;
    const records = Array.from({ length: count }, (_, i) => {
      const record = view(JOURNAL + GATE_JOURNAL.records + i * GATE_JOURNAL.recordSize, GATE_JOURNAL.recordSize);
      return Array.from({ length: GATE_JOURNAL.recordSize / 4 }, (_, j) => record.getUint32(j * 4, true));
    });
    result = {
      observed: Object.fromEntries(Object.entries(V).map(([name, address]) => [name, machine.read(address)])),
      records,
      header: {
        magic: header.getUint32(GATE_JOURNAL.magic, true),
        capacity: header.getUint32(GATE_JOURNAL.capacity, true),
        overflow: header.getUint32(GATE_JOURNAL.overflow, true),
        stamp: header.getUint32(GATE_JOURNAL.stamp, true),
      },
      depth: machine.read(GATE_PAGE + GATE_DATA.depth),
    };
  });
  return result;
}

describe('参数日志闸门（真实 v86）', () => {
  it('范围内且记录开关打开：图元不绘制，参数、寄存器与指针块被记录；调用者的寄存器与栈不变', async () => {
    const r = await run({});
    expect(r.observed.blits).toBe(0);
    expect(r.header.magic).toBe(GATE_JOURNAL_MAGIC);
    expect(r.records).toHaveLength(3);
    const first = r.records[0]!;
    expect(first.slice(0, 7)).toEqual([7, 0x1111_0000, 0x2222_0000, SHAPE, RECT, 0xdead, 0]);
    expect(first.slice(17, 21)).toEqual([10, 20, 30, 40]);
    expect(first.slice(21, 23)).toEqual([0, 0]);
    expect(r.records[2]![1]).toBe(0x1111_0002);
    expect(r.observed.esp1).toBe(r.observed.esp0);
    expect(r.observed).toMatchObject({ esi: 0x5a5a_0001, edi: 0x5a5a_0002, ebx: 0x5a5a_0003 });
    expect(r.depth).toBe(0);
  });
  it('记录开关关闭、形状过滤不符或不在范围内时，图元照原样绘制', async () => {
    expect((await run({ switches: ['wrap', 'prim'] })).observed.blits).toBe(3);
    expect((await run({ shapeGlobal: 0x1234 })).observed.blits).toBe(3);
    expect((await run({ shapeGlobal: 0x1234 })).records).toHaveLength(0);
    expect((await run({ switches: ['prim', 'overlay:record'] })).observed.blits).toBe(3);
  });
  it('外层 suppress 仍按原语义整体屏蔽且不记录', async () => {
    const r = await run({ wrap: { kind: 'suppress' }, switches: ['wrap', 'prim', 'overlay:record'] });
    expect(r.observed.blits).toBe(0);
    expect(r.records).toHaveLength(0);
    expect(r.depth).toBe(0);
  });
  it('指针参数为空则对应块保持为零；无形状过滤时全部记录', async () => {
    const r = await run({ spec: { ...SPEC } });
    expect(r.records).toHaveLength(3);
    expect(r.records[1]!.slice(21, 23)).toEqual([0, 0]);
  });
  it('日志写满后计数 overflow、不越界；整帧仍被屏蔽', async () => {
    const r = await run({ journalSize: GATE_JOURNAL.records + 2 * GATE_JOURNAL.recordSize });
    expect(r.header.capacity).toBe(2);
    expect(r.records).toHaveLength(2);
    expect(r.header.overflow).toBe(1);
    expect(r.observed.blits).toBe(0);
  });
  it('带 id 的范围：每条记录带上该 id，返回后深度字恢复为零；不带 id 的范围记为 0', async () => {
    const scope = GATE_JOURNAL.scope / 4;
    const tagged = await run({ wrap: { kind: 'scope', id: 9 } });
    expect(tagged.records).toHaveLength(3);
    expect(tagged.records.map((record) => record[scope])).toEqual([9, 9, 9]);
    expect(tagged.observed.blits).toBe(0);
    expect(tagged.depth).toBe(0);
    expect(tagged.observed.esp1).toBe(tagged.observed.esp0);
    expect((await run({})).records.map((record) => record[scope])).toEqual([0, 0, 0]);
    await expect(run({ wrap: { kind: 'scope', id: 256 } })).rejects.toThrow('bad scope id');
  });
  it('第三个指针块（+100）与前两个互不覆盖', async () => {
    const r = await run({
      spec: {
        id: 7,
        args: 4,
        deref: [
          { arg: 1, dwords: 2, slot: 0 },
          { arg: 3, dwords: 2, slot: 1 },
          { arg: 1, dwords: 4, slot: 2 },
        ],
      },
    });
    const first = r.records[0]!;
    expect(first.slice(17, 19)).toEqual([10, 20]);
    expect(first.slice(GATE_JOURNAL.derefOffsets[2]! / 4, GATE_JOURNAL.derefOffsets[2]! / 4 + 4)).toEqual([
      10, 20, 30, 40,
    ]);
    expect(first[GATE_JOURNAL.scope / 4]).toBe(0);
    expect(first[GATE_JOURNAL.anchor / 4]).toBe(GATE_NO_ANCHOR);
  });
  it('支持 UTF-16 字符串复制、指针块字节偏移、thiscall 上下文与锚点打包及 scopeSwitches 开关', async () => {
    const runContextCase = async (switches: string[]) => {
      let blits = 0;
      let recBytes: Uint8Array<ArrayBufferLike> = new Uint8Array(GATE_JOURNAL.recordSize);
      let depth = 0;
      let anchorWord = 0;
      await withGuestMachine(async (machine) => {
        const { passSite } = program(machine);
        const WSTR = VARS + 0x180;
        const FONT = VARS + 0x200;
        const ANCHOR_PT = VARS + 0x260;
        // Write UTF-16LE "主要" (0x4E3B, 0x8981, 0) at WSTR
        machine.memory.write_memory(new Uint8Array([0x3b, 0x4e, 0x81, 0x89, 0x00, 0x00]), WSTR);
        machine.write(FONT + 0x24, 0xf800);
        machine.write(FONT + 0x28, 12);
        machine.write(ANCHOR_PT, -15);
        machine.write(ANCHOR_PT + 4, 240);
        const pass: number[] = [
          0x6a,
          0x00,
          0x68,
          ...le32(0xdead),
          0x68,
          ...le32(WSTR),
          0x68,
          ...le32(FONT),
        ];
        pass.push(...call(PASS + pass.length, PRIM), 0xc2, 0x04, 0x00);
        machine.code(PASS, pass);
        const main: number[] = [0xb9, ...le32(0x7777_8888), 0x68, ...le32(ANCHOR_PT)];
        const customPassSite = PROGRAM + main.length;
        main.push(...call(customPassSite, PASS), ...finish);
        machine.code(PROGRAM, main);
        void passSite;

        const builder = new GuestGateBuilder(machine.memory, GATE_PAGE, GATE_CODE, GATE_CODE + 0x1000, {
          thread: MAIN_THREAD,
          journal: { address: JOURNAL, size: 0x1000 },
        });
        builder.addGate({
          name: 'wrap',
          site: { kind: 'call', address: customPassSite, target: PASS },
          action: { kind: 'scope', id: 14, context: { owner: 'ecx', anchorArg: 0 } },
        });
        builder.addGate({
          name: 'prim',
          site: { kind: 'entry', address: PRIM, prologue: [0x83, 0xec, 0x10, 0x53, 0x55] },
          action: {
            kind: 'blit',
            returnBytes: 0x10,
            returnValue: 1,
            record: {
              id: 12,
              args: 4,
              wideString: { arg: 1, maxChars: 8, offset: 28 },
              deref: [{ arg: 0, offset: 0x24, dwords: 2, slot: 0 }],
              scopeSwitches: [{ scope: 14, switch: 'allow:14' }],
            },
          },
        });
        const installed = builder.install();
        if (!installed.ok) throw new Error(installed.reason);
        writeGateSwitches(machine.memory, installed.gates, switches);
        await machine.run();
        blits = machine.read(V.blits);
        recBytes = machine.memory.read_memory(JOURNAL + GATE_JOURNAL.records, GATE_JOURNAL.recordSize);
        depth = machine.read(GATE_PAGE + GATE_DATA.depth);
        anchorWord = machine.read(GATE_PAGE + GATE_DATA.contextAnchor);
      });
      return { blits, rec: new DataView(recBytes.buffer, recBytes.byteOffset, recBytes.byteLength), depth, anchorWord };
    };

    const off = await runContextCase(['wrap', 'prim', 'overlay:record']);
    expect(off.blits).toBe(1);

    const on = await runContextCase(['wrap', 'prim', 'overlay:record', 'allow:14']);
    expect(on.blits).toBe(0);
    expect(on.rec.getUint16(28, true)).toBe(0x4e3b);
    expect(on.rec.getUint16(30, true)).toBe(0x8981);
    expect(on.rec.getUint16(32, true)).toBe(0);
    expect(on.rec.getUint32(68, true)).toBe(0xf800);
    expect(on.rec.getUint32(72, true)).toBe(12);
    expect(on.rec.getUint32(GATE_JOURNAL.scope, true)).toBe(14);
    expect(on.rec.getUint32(GATE_JOURNAL.owner, true)).toBe(0x7777_8888);
    const packed = on.rec.getUint32(GATE_JOURNAL.anchor, true);
    expect((packed << 16) >> 16).toBe(-15);
    expect(packed >> 16).toBe(240);
    expect(on.depth).toBe(0);
    expect(on.anchorWord).toBe(GATE_NO_ANCHOR);
  });
});
