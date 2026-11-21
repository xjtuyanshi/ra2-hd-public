import type { GuestMemory } from '../../vm86/win32';
import { le32 } from './bytes';

/**
 * Runtime-switchable guest code gates: small generated x86 stubs placed in front of original functions, each enabled by
 * one bit ("switch") in a data page the host writes. With every switch off a stub only tests its bit and continues into
 * the original code, so behaviour is unchanged; the host flips switches at any time without touching code again.
 *
 * Game modules own every address and signature; this module only knows the three attachment kinds and these actions:
 *
 * - `skip`: return at once (`ret returnBytes`, eax = returnValue) instead of running the function. Only for functions
 *   that do nothing but draw: whatever else they do (ageing, freeing, list upkeep) is skipped with them.
 * - `suppress` / `unsuppress`: run the original with the shared suppression depth raised (or cleared), restoring it on
 *   return. The caller's return address is swapped for a shared trampoline and kept on a private return stack, so the
 *   stub needs no knowledge of the function's arguments or calling convention.
 * - `blit`: return at once only while the suppression depth is non-zero, i.e. while called (directly or indirectly) from
 *   inside a suppressed function. Used on low-level drawing primitives. With a `record` spec the primitive also keeps
 *   a bounded journal of its arguments while called from inside a `scope` (below): see `GateRecordSpec`.
 * - `scope`: run the original with the scope count of the depth word raised. It suppresses nothing by itself; only
 *   `blit` gates that carry a `record` spec react, and each of them draws natively again whenever its record switch is
 *   off, the shape filter does not match or the call is outside every scope. A scope may carry an `id` (1..255) that
 *   every record made inside it stores, so the host can tell which caller issued a primitive; a scope without an id
 *   nested in one keeps the outer id, and the previous id returns with the scope's own return.
 * - `unscope`: run the original with the scope count and id cleared (the suppression count stays), restoring them on
 *   return: a callee of a scoped function whose own drawing must stay native.
 *
 * Switches can be written in two ways (`writeGateSwitches`): directly into the live bitmap the stubs test, or into a
 * pending bitmap that guest code copies into the live one at a point the game module chooses (`emitLatchSwitches`),
 * typically the start of a frame, so a change never takes effect halfway through one.
 *
 * Guest threads: the suppression depth and the return stack are single words shared by every guest thread, and the VM
 * preempts threads at any instruction. With the `thread` option every gate acts only on the configured owner thread
 * (the one that runs the gated drawing code); any other thread, for example one preempting the owner while the depth
 * is raised, always runs the original code.
 *
 * Nothing is written unless every site still holds its documented original bytes (all-or-nothing), and `restore` puts
 * the original bytes back. Guest-written state (depth, return stack, counters) lives on its own 4 KiB page: v86 treats
 * writes to a page holding compiled code as self-modifying code, so data must never share a page with the stubs.
 */

/** Where a gate attaches. The installer verifies the original state before writing. */
export type GateSite =
  /** A dword function pointer (typically a vtable slot) that currently holds `target`. */
  | { readonly kind: 'pointer'; readonly address: number; readonly target: number }
  /** An `E8 rel32` call instruction that currently calls `target`. */
  | { readonly kind: 'call'; readonly address: number; readonly target: number }
  /**
   * The start of a function: `prologue` (at least 5 bytes of whole, position-independent instructions, never a branch
   * target) is replaced by a jump to the stub and re-executed there before continuing after it.
   */
  | { readonly kind: 'entry'; readonly address: number; readonly prologue: readonly number[] };

export type GateAction =
  | { readonly kind: 'skip'; readonly returnBytes: number; readonly returnValue?: number }
  | { readonly kind: 'suppress' }
  | { readonly kind: 'unsuppress' }
  | { readonly kind: 'scope'; readonly id?: number }
  | { readonly kind: 'unscope' }
  | {
      readonly kind: 'blit';
      readonly returnBytes: number;
      readonly returnValue?: number;
      readonly record?: GateRecordSpec;
    };

/**
 * Journal of one drawing primitive's arguments. Each record is `GATE_JOURNAL.recordBytes` long: gate id, `ecx`, `edx`,
 * the first `args` stack dwords (the dword after the return address first), then up to three blocks copied from
 * pointer arguments (`deref`: stack dword index, size in dwords <= 4, slots at +68, +84 and +100), because those
 * pointers usually target caller stack temporaries that are gone when the host reads. A null or implausible pointer
 * leaves its block zero. The dword at +116 is the id of the enclosing `scope` (0 when it has none). `shapeFilter` records only calls whose stack argument equals the dword at a game global
 * (for example one SHP); every other call is drawn natively.
 */
export interface GateRecordSpec {
  readonly id: number;
  readonly args: number;
  readonly deref?: readonly { readonly arg: number; readonly dwords: number; readonly slot: 0 | 1 | 2 }[];
  readonly shapeFilter?: { readonly arg: number; readonly address: number };
  /** Calls the shape filter rejects may still be kept as compact marks (needs `shapeFilter` and a mark area). */
  readonly marks?: GateMarkSpec;
}

/**
 * Compact journal of small repeated shape draws (health pips: many per frame, so a 128-byte record each would be too
 * much to mirror). A call is kept only inside the scope with id `scope` and when stack argument `arg` equals the dword
 * at one of `globals` (the index is the record's `slot`). Each mark is `GATE_JOURNAL.markSize` bytes: a header dword
 * (`id`, scope id << 8, slot << 16, bit 24 set when the anchor was copied), the `frameArg` stack dword, the two dwords
 * at the `pointArg` pointer, the `flagsArg` stack dword, the caller's `esi`, and two dwords at the caller's `edi`.
 * The game module guarantees what the scoped caller keeps in those callee-saved registers (for example the object
 * and its screen anchor); a null or implausible `edi` leaves the anchor out. When the mark area is full or the point
 * pointer is implausible the call is drawn natively and counted in `markFallback`: nothing is ever dropped.
 */
export interface GateMarkSpec {
  readonly id: number;
  readonly scope: number;
  readonly arg: number;
  readonly globals: readonly number[];
  readonly frameArg: number;
  readonly pointArg: number;
  readonly flagsArg: number;
}

export interface GateSpec {
  /** Unique name; also the name of the switch that enables this gate. */
  readonly name: string;
  readonly site: GateSite;
  readonly action: GateAction;
  /**
   * thiscall gates only: when the byte at [ecx + thisByteOffset] is non-zero, the switch named `switch` is consulted
   * instead of the gate's own (for example to classify one class's instances into two categories).
   */
  readonly alternate?: { readonly thisByteOffset: number; readonly switch: string };
}

/** Data page layout (offsets from the page base). */
export const GATE_DATA = {
  magic: 0x000,
  depth: 0x004,
  returnStackPointer: 0x008,
  /** 256 switch bits. */
  switches: 0x010,
  /** 32 dwords owned by the game module (flags, colours, requests, statistics). */
  user: 0x030,
  /** 256 pending switch bits, copied into `switches` by `emitLatchSwitches` code. */
  pendingSwitches: 0x0c0,
  /** One hit counter per gate (incremented whenever the gate acts). */
  counters: 0x100,
  returnStack: 0x500,
  size: 0x1000,
} as const;
export const GATE_MAGIC = 0x4554_4147; // 'GATE'

/** Depth word: the low half counts suppressed calls, bits 16..23 count `scope` calls, bits 24..31 hold the scope id. */
export const GATE_DEPTH_SUPPRESS_MASK = 0xffff;
export const GATE_DEPTH_SCOPE = 0x10000;
export const GATE_DEPTH_SCOPE_ID_SHIFT = 24;

/**
 * Argument journal block (guest memory the game module reserves, 4 KiB aligned): a 64-byte header, then fixed-size
 * records. `writePointer` is the next record address and is reset by `emitJournalFlip` at a frame boundary, which
 * also advances `stamp`. A full journal counts `overflow` and drops further records of that frame.
 */
export const GATE_JOURNAL = {
  magic: 0x00,
  version: 0x04,
  recordBytes: 0x08,
  capacity: 0x0c,
  stamp: 0x10,
  overflow: 0x14,
  writePointer: 0x20,
  limit: 0x24,
  /** Compact marks (version 2 blocks): next mark address, last usable mark address, first mark address. */
  markPointer: 0x28,
  markLimit: 0x2c,
  markBase: 0x30,
  /** Marks of this frame that were drawn natively because the area was full or an argument was implausible. */
  markFallback: 0x34,
  markSize: 32,
  records: 0x40,
  recordSize: 128,
  maxArgs: 14,
  derefOffsets: [68, 84, 100] as readonly number[],
  /** Id of the enclosing scope. */
  scope: 116,
} as const;
export const GATE_JOURNAL_MAGIC = 0x4c4e_524a; // 'JRNL'
export const MAX_GATE_SWITCHES = 256;
const MAX_GATES = (GATE_DATA.returnStack - GATE_DATA.counters) / 4;

type Operand = number | string;

/** Minimal x86-32 emitter for the handful of instructions the stubs need; labels may be referenced before definition. */
export class GateAssembler {
  readonly bytes: number[] = [];
  private readonly labels = new Map<string, number>();
  /** `end` is the byte index a rel32 field is relative to; null marks an absolute imm32. */
  private readonly fixups: { at: number; label: string; end: number | null }[] = [];

  constructor(readonly base: number) {}

  get here(): number {
    return this.base + this.bytes.length;
  }

  label(name: string): void {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.here);
  }

  raw(...bytes: readonly number[]): this {
    for (const byte of bytes) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error(`bad byte ${byte}`);
      this.bytes.push(byte);
    }
    return this;
  }

  u32(value: number): this {
    return this.raw(...le32(value));
  }

  /** Absolute address of a label as an imm32 (resolved in `finish`). */
  abs32(label: string): this {
    this.fixups.push({ at: this.bytes.length, label, end: null });
    return this.u32(0);
  }

  /** rel32 to an absolute address or a label, relative to the end of the instruction (`end` bytes after the field). */
  private rel32(target: Operand): this {
    if (typeof target === 'number') return this.u32(target - (this.here + 4));
    this.fixups.push({ at: this.bytes.length, label: target, end: this.bytes.length + 4 });
    return this.u32(0);
  }

  jmp(target: Operand): this {
    return this.raw(0xe9).rel32(target);
  }
  call(target: Operand): this {
    return this.raw(0xe8).rel32(target);
  }
  /** Near conditional jump; `cc` is the low nibble of the 0F 8x opcode (2 = jc, 3 = jnc, 4 = je, 5 = jne). */
  jcc(cc: number, target: Operand): this {
    return this.raw(0x0f, 0x80 | cc).rel32(target);
  }
  jc(target: Operand): this {
    return this.jcc(2, target);
  }
  jnc(target: Operand): this {
    return this.jcc(3, target);
  }
  je(target: Operand): this {
    return this.jcc(4, target);
  }
  jne(target: Operand): this {
    return this.jcc(5, target);
  }
  jae(target: Operand): this {
    return this.jcc(3, target);
  }
  jb(target: Operand): this {
    return this.jcc(2, target);
  }
  /** Unsigned above. */
  ja(target: Operand): this {
    return this.jcc(7, target);
  }
  /** bt dword [address], bit (CF = bit). */
  btMem(address: number, bit: number): this {
    return this.raw(0x0f, 0xba, 0x25)
      .u32(address)
      .raw(bit & 31);
  }
  /** cmp dword [address], imm8 (sign-extended). */
  cmpMemImm8(address: number, value: number): this {
    return this.raw(0x83, 0x3d)
      .u32(address)
      .raw(value & 255);
  }
  /** cmp dword [address], imm (imm8 form when the value fits sign-extended, imm32 otherwise). */
  cmpMemImm(address: number, value: number): this {
    return value >= -128 && value <= 127
      ? this.cmpMemImm8(address, value)
      : this.raw(0x81, 0x3d).u32(address).u32(value);
  }
  /** cmp byte [ecx + offset], imm8. */
  cmpByteEcx(offset: number, value: number): this {
    return this.raw(0x80, 0xb9)
      .u32(offset)
      .raw(value & 255);
  }
  incMem(address: number): this {
    return this.raw(0xff, 0x05).u32(address);
  }
  /** test dword [address], imm32. */
  testMemImm(address: number, value: number): this {
    return this.raw(0xf7, 0x05).u32(address).u32(value);
  }
  /** mov eax, [esp + offset] (offset 0..127). */
  movEaxEsp(offset: number): this {
    return this.raw(0x8b, 0x44, 0x24, offset & 0x7f);
  }
  /** cmp eax, [address]. */
  cmpEaxMem(address: number): this {
    return this.raw(0x3b, 0x05).u32(address);
  }
  movMemImm(address: number, value: number): this {
    return this.raw(0xc7, 0x05).u32(address).u32(value);
  }
  movEaxMem(address: number): this {
    return this.raw(0xa1).u32(address);
  }
  movMemEax(address: number): this {
    return this.raw(0xa3).u32(address);
  }
  movEcxMem(address: number): this {
    return this.raw(0x8b, 0x0d).u32(address);
  }
  movMemEcx(address: number): this {
    return this.raw(0x89, 0x0d).u32(address);
  }
  movEaxImm(value: number): this {
    return value === 0 ? this.raw(0x31, 0xc0) : this.raw(0xb8).u32(value);
  }
  pushImm(value: number): this {
    return value >= -128 && value <= 127 ? this.raw(0x6a, value & 255) : this.raw(0x68).u32(value);
  }
  pushMem(address: number): this {
    return this.raw(0xff, 0x35).u32(address);
  }
  ret(bytes = 0): this {
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > 0xffff || bytes % 4) throw new Error(`bad ret ${bytes}`);
    return bytes ? this.raw(0xc2, bytes & 255, bytes >> 8) : this.raw(0xc3);
  }

  /** Resolve label references; throws on an unknown label. */
  finish(): Uint8Array {
    for (const fixup of this.fixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`unknown label ${fixup.label}`);
      const value = fixup.end === null ? target : target - (this.base + fixup.end);
      this.bytes.splice(fixup.at, 4, ...le32(value));
    }
    this.fixups.length = 0;
    return new Uint8Array(this.bytes);
  }
}

export interface GateMismatch {
  readonly name: string;
  readonly address: number;
  readonly expected: readonly number[];
  readonly actual: readonly number[];
}

/** A queued write: `original` is verified first, then replaced by `replacement`. */
interface SitePatch {
  readonly name: string;
  readonly address: number;
  readonly original: readonly number[];
  readonly replacement: readonly number[];
}

export interface InstalledGates {
  /** Page-aligned data page (GATE_DATA layout). */
  readonly data: number;
  readonly code: number;
  readonly codeSize: number;
  /** Switch name → bit index. */
  readonly switches: ReadonlyMap<string, number>;
  /** Gate name → index into the counter array. */
  readonly gates: readonly string[];
  readonly patches: readonly { name: string; address: number; original: readonly number[] }[];
}

export interface GuestGateOptions {
  /**
   * Restrict every gate to one guest thread: the dword at `currentAddress` holds the running thread's id (maintained by
   * the VM across switches), and gates act only while it equals `owner`. Supplied by the caller, which knows both the
   * VM's thread bookkeeping and which thread runs the gated code. Native x86 hosts can instead supply the TEB field
   * at `fsOffset`; both comparisons leave general-purpose registers untouched. Without it gates act on every thread.
   */
  readonly thread?:
    | { readonly currentAddress: number; readonly owner: number; readonly fsOffset?: never }
    | { readonly fsOffset: number; readonly owner: number; readonly currentAddress?: never };
  /**
   * Argument journal block for `record` gates; its header is written by `install`. `markBytes` reserves that many
   * bytes at the end of the block for compact marks (`GateMarkSpec`), which makes it a version 2 block.
   */
  readonly journal?: { readonly address: number; readonly size: number; readonly markBytes?: number };
}

/**
 * Collects gates and custom patches, emits their stubs into `code`, and installs everything only if every site verifies.
 * `data` must be a 4 KiB page that holds no code; `code` must not share that page.
 */
export class GuestGateBuilder {
  readonly asm: GateAssembler;
  private readonly switchBits = new Map<string, number>();
  private readonly gateNames: string[] = [];
  private readonly patches: SitePatch[] = [];
  private readonly mismatches: GateMismatch[] = [];
  private readonly post: string = 'gate:post';

  constructor(
    private readonly memory: GuestMemory,
    readonly data: number,
    readonly code: number,
    private readonly codeLimit: number,
    private readonly options: GuestGateOptions = {},
  ) {
    if (data % 0x1000) throw new Error('gate data page must be 4 KiB aligned');
    if (code < data + GATE_DATA.size && codeLimit > data) throw new Error('gate code must not share the data page');
    const thread = options.thread;
    if (
      thread &&
      (!Number.isInteger(thread.currentAddress ?? thread.fsOffset) ||
        !Number.isInteger(thread.owner) ||
        thread.owner < 0 ||
        thread.owner > 0xffff_ffff ||
        (thread.currentAddress !== undefined && thread.fsOffset !== undefined))
    )
      throw new Error('bad gate thread configuration');
    this.asm = new GateAssembler(code);
    this.emitPost();
  }

  /** Bit index of a switch, allocated on first use. */
  switchBit(name: string): number {
    let bit = this.switchBits.get(name);
    if (bit === undefined) {
      bit = this.switchBits.size;
      if (bit >= MAX_GATE_SWITCHES) throw new Error('too many gate switches');
      this.switchBits.set(name, bit);
    }
    return bit;
  }

  /** Dword holding a switch bit, for `bt`. */
  switchWord(name: string): { address: number; bit: number } {
    const bit = this.switchBit(name);
    return { address: this.data + GATE_DATA.switches + (bit >> 5) * 4, bit: bit & 31 };
  }

  userWord(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= 32) throw new Error(`bad user word ${index}`);
    return this.data + GATE_DATA.user + index * 4;
  }

  get depthAddress(): number {
    return this.data + GATE_DATA.depth;
  }

  /** Game-specific custom stubs use the same ownership guard as ordinary gates. */
  emitOwnerThreadCheck(continuation: string): void {
    const thread = this.options.thread;
    if (!thread) return;
    if (thread.fsOffset !== undefined)
      this.asm.raw(0x64, 0x81, 0x3d).u32(thread.fsOffset).u32(thread.owner).jne(continuation);
    else this.asm.cmpMemImm(thread.currentAddress, thread.owner).jne(continuation);
  }

  /**
   * Emit code that copies the pending switch bitmap into the live one, preserving every register and the flags. The game
   * module places it where a switch change may take effect (see `writeGateSwitches`).
   */
  emitLatchSwitches(): void {
    const { asm } = this;
    asm.raw(0x50); // push eax
    for (let offset = 0; offset < MAX_GATE_SWITCHES / 8; offset += 4) {
      asm.movEaxMem(this.data + GATE_DATA.pendingSwitches + offset);
      asm.movMemEax(this.data + GATE_DATA.switches + offset);
    }
    asm.raw(0x58); // pop eax
  }

  /**
   * Append one journal record (see GateRecordSpec). Runs at the entry of a drawing primitive, so it may use eax, ecx
   * and edx (the callee may clobber them) after saving the incoming ecx/edx into the record; ebx, esi and edi are
   * preserved. The caller's stack arguments start at [esp + 16] after the three pushes.
   */
  private emitRecord(index: number, spec: GateRecordSpec): void {
    const journal = this.options.journal;
    if (!journal) throw new Error('record gates need a journal block');
    if (!Number.isInteger(spec.args) || spec.args < 0 || spec.args > GATE_JOURNAL.maxArgs)
      throw new Error('bad record argument count');
    const { asm } = this;
    const at = (offset: number) => journal.address + offset;
    const overflow = `gate:${index}:journal-full`,
      done = `gate:${index}:journal-done`;
    asm.raw(0x56, 0x57, 0x53); // push esi; push edi; push ebx
    asm.movEaxMem(at(GATE_JOURNAL.writePointer));
    asm.cmpEaxMem(at(GATE_JOURNAL.limit)).ja(overflow);
    asm.raw(0x8d, 0x98).u32(GATE_JOURNAL.recordSize); // lea ebx, [eax + recordSize]
    asm.raw(0x89, 0x1d).u32(at(GATE_JOURNAL.writePointer)); // mov [writePointer], ebx
    asm.raw(0x89, 0xc7); // mov edi, eax
    asm.raw(0xc7, 0x07).u32(spec.id); // mov dword [edi], id
    asm.raw(0x89, 0x4f, 0x04); // mov [edi + 4], ecx
    asm.raw(0x89, 0x57, 0x08); // mov [edi + 8], edx
    if (spec.args) {
      asm.raw(0x8d, 0x74, 0x24, 0x10); // lea esi, [esp + 16]
      asm.raw(0x83, 0xc7, 0x0c); // add edi, 12
      asm.raw(0xb9).u32(spec.args).raw(0xf3, 0xa5); // mov ecx, args; rep movsd
    }
    (spec.deref ?? []).forEach((block, i) => {
      if (!Number.isInteger(block.dwords) || block.dwords < 1 || block.dwords > 4 || block.arg >= spec.args)
        throw new Error('bad record block');
      const skip = `gate:${index}:deref:${i}`;
      asm.raw(0x8b, 0x74, 0x24, (16 + 4 * block.arg) & 0x7f); // mov esi, [esp + 16 + 4 * arg]
      asm.raw(0x81, 0xfe).u32(0x10000).jb(skip); // cmp esi, 0x10000; jb skip (null / implausible)
      asm.raw(0x8d, 0xb8).u32(GATE_JOURNAL.derefOffsets[block.slot]!); // lea edi, [eax + offset]
      asm.raw(0xb9).u32(block.dwords).raw(0xf3, 0xa5);
      asm.label(skip);
    });
    asm.movEcxMem(this.depthAddress);
    asm.raw(0xc1, 0xe9, GATE_DEPTH_SCOPE_ID_SHIFT); // shr ecx, 24
    asm.raw(0x89, 0x48, GATE_JOURNAL.scope); // mov [eax + scope], ecx
    asm.jmp(done);
    asm.label(overflow);
    asm.incMem(at(GATE_JOURNAL.overflow));
    asm.label(done);
    asm.raw(0x5b, 0x5f, 0x5e); // pop ebx; pop edi; pop esi
  }

  /** Layout of the journal block: record capacity and, with a mark area, where the marks start and how many fit. */
  private journalLayout(): { capacity: number; markBase: number; markCapacity: number } | null {
    const journal = this.options.journal;
    if (!journal) return null;
    const markBytes = journal.markBytes ?? 0;
    if (!Number.isInteger(markBytes) || markBytes < 0 || markBytes % GATE_JOURNAL.markSize)
      throw new Error('bad journal mark area');
    const recordBytes = journal.size - markBytes - GATE_JOURNAL.records;
    const capacity = Math.floor(recordBytes / GATE_JOURNAL.recordSize);
    if (capacity < 1) throw new Error('journal block too small');
    return {
      capacity,
      markBase: journal.address + journal.size - markBytes,
      markCapacity: markBytes / GATE_JOURNAL.markSize,
    };
  }

  /**
   * Keep one compact mark (see GateMarkSpec) or fall through to `native`. Runs at the entry of the primitive after the
   * shape filter rejected the call; clobbers eax only (ebx and ecx are saved and restored), so the native path sees the
   * caller's registers. The stack arguments start at [esp + 4] on entry.
   */
  private emitMark(index: number, spec: GateMarkSpec, action: { returnBytes: number; returnValue?: number }): void {
    const journal = this.options.journal;
    const layout = this.journalLayout();
    if (!journal || !layout || layout.markCapacity < 1) throw new Error('mark gates need a journal mark area');
    const valid = (value: number, limit: number) => Number.isInteger(value) && value >= 0 && value <= limit;
    if (
      !valid(spec.id, 255) ||
      !valid(spec.scope, 127) ||
      spec.scope < 1 ||
      !spec.globals.length ||
      spec.globals.length > 255 ||
      ![spec.arg, spec.frameArg, spec.pointArg, spec.flagsArg].every((arg) => valid(arg, GATE_JOURNAL.maxArgs - 1))
    )
      throw new Error('bad mark spec');
    const { asm } = this;
    const at = (offset: number) => journal.address + offset;
    const native = `gate:${index}:continue`,
      common = `gate:${index}:mark`,
      reject = `gate:${index}:mark-reject`;
    asm.movEaxMem(this.depthAddress);
    asm.raw(0xc1, 0xe8, GATE_DEPTH_SCOPE_ID_SHIFT); // shr eax, 24
    asm.raw(0x83, 0xf8, spec.scope).jne(native); // cmp eax, scope
    asm.movEaxEsp(4 + 4 * spec.arg);
    spec.globals.forEach((address, slot) => asm.cmpEaxMem(address).je(`gate:${index}:mark:${slot}`));
    asm.jmp(native);
    spec.globals.forEach((_, slot) => {
      asm.label(`gate:${index}:mark:${slot}`);
      asm.raw(0x53, 0xbb).u32(slot).jmp(common); // push ebx; mov ebx, slot
    });
    // From here the stack holds the saved ebx: arguments start at [esp + 8].
    asm.label(common);
    asm.movEaxMem(at(GATE_JOURNAL.markPointer));
    asm.cmpEaxMem(at(GATE_JOURNAL.markLimit)).ja(reject);
    asm.raw(0xc1, 0xe3, 0x10); // shl ebx, 16
    asm.raw(0x81, 0xcb).u32(spec.id | (spec.scope << 8)); // or ebx, id | scope << 8
    asm.raw(0x89, 0x18); // mov [eax], ebx
    asm.raw(0x8b, 0x5c, 0x24, 8 + 4 * spec.pointArg); // mov ebx, [esp + point]
    asm.raw(0x81, 0xfb).u32(0x10000).jb(reject); // cmp ebx, 0x10000 (null / implausible: draw natively)
    asm.raw(0x51); // push ecx: arguments now start at [esp + 12]
    asm.raw(0x8b, 0x0b, 0x89, 0x48, 0x08); // mov ecx, [ebx]; mov [eax + 8], ecx
    asm.raw(0x8b, 0x4b, 0x04, 0x89, 0x48, 0x0c); // mov ecx, [ebx + 4]; mov [eax + 12], ecx
    asm.raw(0x8b, 0x4c, 0x24, 12 + 4 * spec.frameArg, 0x89, 0x48, 0x04); // mov ecx, [esp + frame]; mov [eax + 4], ecx
    asm.raw(0x8b, 0x4c, 0x24, 12 + 4 * spec.flagsArg, 0x89, 0x48, 0x10); // mov ecx, [esp + flags]; mov [eax + 16], ecx
    asm.raw(0x89, 0x70, 0x14); // mov [eax + 20], esi
    const noAnchor = `gate:${index}:mark-no-anchor`;
    asm.raw(0x81, 0xff).u32(0x10000).jb(noAnchor); // cmp edi, 0x10000
    asm.raw(0x8b, 0x0f, 0x89, 0x48, 0x18); // mov ecx, [edi]; mov [eax + 24], ecx
    asm.raw(0x8b, 0x4f, 0x04, 0x89, 0x48, 0x1c); // mov ecx, [edi + 4]; mov [eax + 28], ecx
    asm.raw(0x81, 0x08).u32(1 << 24); // or dword [eax], anchor bit
    asm.label(noAnchor);
    asm.raw(0x59); // pop ecx
    asm.raw(0x83, 0xc0, GATE_JOURNAL.markSize); // add eax, markSize
    asm.movMemEax(at(GATE_JOURNAL.markPointer));
    asm.raw(0x5b); // pop ebx
    asm.incMem(this.data + GATE_DATA.counters + index * 4);
    asm.movEaxImm(action.returnValue ?? 0).ret(action.returnBytes);
    asm.label(reject);
    asm.incMem(at(GATE_JOURNAL.markFallback));
    asm.raw(0x5b).jmp(native); // pop ebx
  }

  /**
   * Start a new journal frame: advance the stamp, clear the overflow count and rewind the write pointers. Clobbers eax
   * only. The game module places it at a frame boundary on the drawing thread.
   */
  emitJournalFlip(): void {
    const journal = this.options.journal;
    const layout = this.journalLayout();
    if (!journal || !layout) return;
    const { asm } = this;
    const at = (offset: number) => journal.address + offset;
    asm.movEaxMem(at(GATE_JOURNAL.stamp)).raw(0x40).movMemEax(at(GATE_JOURNAL.stamp)); // inc eax
    asm.movMemImm(at(GATE_JOURNAL.overflow), 0);
    asm.raw(0xb8).u32(at(GATE_JOURNAL.records)).movMemEax(at(GATE_JOURNAL.writePointer));
    if (layout.markCapacity) {
      asm.movMemImm(at(GATE_JOURNAL.markFallback), 0);
      asm.raw(0xb8).u32(layout.markBase).movMemEax(at(GATE_JOURNAL.markPointer));
    }
  }

  /** Queue a verified byte replacement owned by the game module (for sites the three attachment kinds cannot express). */
  patch(name: string, address: number, original: readonly number[], replacement: readonly number[]): void {
    if (replacement.length !== original.length) throw new Error(`${name}: patch length differs from original`);
    this.verify(name, address, original);
    this.patches.push({ name, address, original, replacement });
  }

  /** Emit the stub for one gate and queue its site patch. Returns the stub address. */
  addGate(spec: GateSpec): number {
    if (this.gateNames.includes(spec.name)) throw new Error(`duplicate gate ${spec.name}`);
    if (this.gateNames.length >= MAX_GATES) throw new Error('too many gates');
    const index = this.gateNames.length;
    this.gateNames.push(spec.name);
    const counter = this.data + GATE_DATA.counters + index * 4;
    const { asm } = this;
    const entry = asm.here;
    const cont = `gate:${index}:continue`;
    const on = `gate:${index}:on`;
    const { action } = spec;
    if (action.kind === 'blit') {
      if (action.record) asm.cmpMemImm8(this.depthAddress, 0).je(cont);
      else asm.testMemImm(this.depthAddress, GATE_DEPTH_SUPPRESS_MASK).je(cont);
    }
    const own = this.switchWord(spec.name);
    if (spec.alternate) {
      const other = this.switchWord(spec.alternate.switch);
      const alternate = `gate:${index}:alternate`;
      asm.cmpByteEcx(spec.alternate.thisByteOffset, 0).jne(alternate);
      asm.btMem(own.address, own.bit).jnc(cont).jmp(on);
      asm.label(alternate);
      asm.btMem(other.address, other.bit).jnc(cont);
    } else {
      asm.btMem(own.address, own.bit).jnc(cont);
    }
    asm.label(on);
    this.emitOwnerThreadCheck(cont);
    if (action.kind === 'blit' && action.record) {
      const plain = `gate:${index}:plain`;
      asm.testMemImm(this.depthAddress, GATE_DEPTH_SUPPRESS_MASK).jne(plain);
      const recording = this.switchWord('overlay:record');
      asm.btMem(recording.address, recording.bit).jnc(cont);
      const filter = action.record.shapeFilter;
      const marks = action.record.marks;
      if (marks && !filter) throw new Error('mark gates need a shape filter');
      const rejected = marks ? `gate:${index}:marks` : cont;
      if (filter)
        asm
          .movEaxEsp(4 + 4 * filter.arg)
          .cmpEaxMem(filter.address)
          .jne(rejected);
      asm.incMem(counter);
      this.emitRecord(index, action.record);
      asm.movEaxImm(action.returnValue ?? 0).ret(action.returnBytes);
      if (marks) {
        asm.label(rejected);
        this.emitMark(index, marks, action);
      }
      asm.label(plain);
    }
    asm.incMem(counter);
    if (action.kind === 'skip' || action.kind === 'blit') {
      asm.movEaxImm(action.returnValue ?? 0).ret(action.returnBytes);
    } else {
      const full = `gate:${index}:full`;
      const stack = this.data + GATE_DATA.returnStackPointer;
      asm.raw(0x50, 0x51); // push eax; push ecx
      asm.movEaxMem(stack);
      asm.raw(0x3d).u32(this.data + GATE_DATA.size - 8); // cmp eax, end of the return stack (last slot unused)
      asm.jae(full); // overflow: run the original unwrapped rather than corrupt the stack
      asm.raw(0x8b, 0x4c, 0x24, 0x08); // mov ecx, [esp+8]  (caller's return address)
      asm.raw(0x89, 0x08); // mov [eax], ecx
      asm.movEcxMem(this.depthAddress);
      asm.raw(0x89, 0x48, 0x04); // mov [eax+4], ecx
      asm.raw(0x83, 0xc0, 0x08); // add eax, 8
      asm.movMemEax(stack);
      asm.raw(0xc7, 0x44, 0x24, 0x08).abs32(this.post); // mov dword [esp+8], post
      if (action.kind === 'suppress') asm.incMem(this.depthAddress);
      else if (action.kind === 'scope') {
        asm.raw(0x81, 0x05).u32(this.depthAddress).u32(GATE_DEPTH_SCOPE); // add dword [depth], one scope
        if (action.id !== undefined) {
          if (!Number.isInteger(action.id) || action.id < 1 || action.id > 255) throw new Error('bad scope id');
          asm.raw(0x81, 0x25).u32(this.depthAddress).u32(0x00ff_ffff); // and dword [depth], count bits
          asm
            .raw(0x81, 0x0d)
            .u32(this.depthAddress)
            .u32((action.id << GATE_DEPTH_SCOPE_ID_SHIFT) >>> 0); // or id
        }
      } else if (action.kind === 'unscope') {
        asm.raw(0x81, 0x25).u32(this.depthAddress).u32(GATE_DEPTH_SUPPRESS_MASK); // and dword [depth], suppress count
      } else asm.movMemImm(this.depthAddress, 0);
      asm.label(full);
      asm.raw(0x59, 0x58); // pop ecx; pop eax
    }
    asm.label(cont);
    this.emitContinuation(spec);
    this.queueSite(spec, entry);
    if (asm.here > this.codeLimit) throw new Error('gate code area exhausted');
    return entry;
  }

  /** Verify every queued site, then write data page, stubs and site patches; on any mismatch write nothing. */
  install(): { ok: true; gates: InstalledGates } | { ok: false; reason: string; mismatches: readonly GateMismatch[] } {
    if (this.mismatches.length) return { ok: false, reason: 'original bytes differ', mismatches: [...this.mismatches] };
    const code = this.asm.finish();
    if (this.code + code.length > this.codeLimit) return { ok: false, reason: 'code area exhausted', mismatches: [] };
    const current = this.memory.read_memory(this.data, GATE_DATA.size);
    if (current.length !== GATE_DATA.size || current.some((byte) => byte !== 0))
      return { ok: false, reason: 'data page is not free', mismatches: [] };
    const page = new Uint8Array(GATE_DATA.size);
    const view = new DataView(page.buffer);
    view.setUint32(GATE_DATA.magic, GATE_MAGIC, true);
    view.setUint32(GATE_DATA.returnStackPointer, this.data + GATE_DATA.returnStack, true);
    this.memory.write_memory(page, this.data);
    this.memory.write_memory(code, this.code);
    const journal = this.options.journal;
    const layout = this.journalLayout();
    if (journal && layout) {
      const header = new Uint8Array(GATE_JOURNAL.records);
      const view = new DataView(header.buffer);
      const { capacity } = layout;
      view.setUint32(GATE_JOURNAL.magic, GATE_JOURNAL_MAGIC, true);
      view.setUint32(GATE_JOURNAL.version, layout.markCapacity ? 2 : 1, true);
      if (layout.markCapacity) {
        view.setUint32(GATE_JOURNAL.markPointer, layout.markBase, true);
        view.setUint32(GATE_JOURNAL.markBase, layout.markBase, true);
        view.setUint32(
          GATE_JOURNAL.markLimit,
          layout.markBase + (layout.markCapacity - 1) * GATE_JOURNAL.markSize,
          true,
        );
      }
      view.setUint32(GATE_JOURNAL.recordBytes, GATE_JOURNAL.recordSize, true);
      view.setUint32(GATE_JOURNAL.capacity, capacity, true);
      view.setUint32(GATE_JOURNAL.writePointer, journal.address + GATE_JOURNAL.records, true);
      view.setUint32(
        GATE_JOURNAL.limit,
        journal.address + GATE_JOURNAL.records + (capacity - 1) * GATE_JOURNAL.recordSize,
        true,
      );
      this.memory.write_memory(header, journal.address);
    }
    // Patch sites last: until then nothing reaches the stubs.
    for (const patch of this.patches) this.memory.write_memory(new Uint8Array(patch.replacement), patch.address);
    return {
      ok: true,
      gates: {
        data: this.data,
        code: this.code,
        codeSize: code.length,
        switches: new Map(this.switchBits),
        gates: [...this.gateNames],
        patches: this.patches.map(({ name, address, original }) => ({ name, address, original })),
      },
    };
  }

  private emitPost(): void {
    const { asm } = this;
    const stack = this.data + GATE_DATA.returnStackPointer;
    asm.label(this.post);
    asm.raw(0x50, 0x50, 0x51); // push eax (slot); push eax; push ecx
    asm.movEaxMem(stack);
    asm.raw(0x83, 0xe8, 0x08); // sub eax, 8
    asm.movMemEax(stack);
    asm.raw(0x8b, 0x48, 0x04); // mov ecx, [eax+4]
    asm.movMemEcx(this.depthAddress);
    asm.raw(0x8b, 0x08); // mov ecx, [eax]
    asm.raw(0x89, 0x4c, 0x24, 0x08); // mov [esp+8], ecx
    asm.raw(0x59, 0x58); // pop ecx; pop eax
    asm.ret();
  }

  private emitContinuation(spec: GateSpec): void {
    const { site } = spec;
    if (site.kind === 'entry') {
      if (site.prologue.length < 5) throw new Error(`${spec.name}: prologue shorter than a jump`);
      this.asm.raw(...site.prologue).jmp(site.address + site.prologue.length);
    } else {
      this.asm.jmp(site.target);
    }
  }

  private queueSite(spec: GateSpec, stub: number): void {
    const { site } = spec;
    if (site.kind === 'pointer') {
      const original = le32(site.target);
      this.verify(spec.name, site.address, original);
      this.patches.push({ name: spec.name, address: site.address, original, replacement: le32(stub) });
    } else if (site.kind === 'call') {
      const original = [0xe8, ...le32(site.target - (site.address + 5))];
      this.verify(spec.name, site.address, original);
      this.patches.push({
        name: spec.name,
        address: site.address,
        original,
        replacement: [0xe8, ...le32(stub - (site.address + 5))],
      });
    } else {
      const original = [...site.prologue];
      this.verify(spec.name, site.address, original);
      const replacement = [0xe9, ...le32(stub - (site.address + 5))];
      while (replacement.length < original.length) replacement.push(0x90);
      this.patches.push({ name: spec.name, address: site.address, original, replacement });
    }
  }

  private verify(name: string, address: number, expected: readonly number[]): void {
    let actual: number[];
    try {
      actual = [...this.memory.read_memory(address, expected.length)];
    } catch {
      actual = [];
    }
    if (actual.length !== expected.length || actual.some((byte, i) => byte !== expected[i]))
      this.mismatches.push({ name, address, expected: [...expected], actual });
  }
}

/**
 * Write a switch bitmap: bit i set iff the switch with index i is in `enabled`. `live` (default) takes effect at the
 * next stub the guest runs; `pending` only once guest code emitted by `emitLatchSwitches` copies it.
 */
export function writeGateSwitches(
  memory: GuestMemory,
  gates: InstalledGates,
  enabled: Iterable<string>,
  target: 'live' | 'pending' = 'live',
): void {
  const words = new Uint32Array((MAX_GATE_SWITCHES / 32) | 0);
  for (const name of enabled) {
    const bit = gates.switches.get(name);
    if (bit === undefined) continue;
    words[bit >> 5]! |= 1 << (bit & 31);
  }
  const offset = target === 'pending' ? GATE_DATA.pendingSwitches : GATE_DATA.switches;
  memory.write_memory(new Uint8Array(words.buffer), gates.data + offset);
}

/** Names of the switches set in the live or pending bitmap (diagnostics and tests). */
export function readGateSwitches(
  memory: GuestMemory,
  gates: InstalledGates,
  target: 'live' | 'pending' = 'live',
): string[] {
  const offset = target === 'pending' ? GATE_DATA.pendingSwitches : GATE_DATA.switches;
  const bytes = memory.read_memory(gates.data + offset, MAX_GATE_SWITCHES / 8);
  return [...gates.switches].filter(([, bit]) => bytes[bit >> 3]! & (1 << (bit & 7))).map(([name]) => name);
}

/** Per-gate hit counters (gate name → count). */
export function readGateCounters(memory: GuestMemory, gates: InstalledGates): Record<string, number> {
  const bytes = memory.read_memory(gates.data + GATE_DATA.counters, gates.gates.length * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Object.fromEntries(gates.gates.map((name, index) => [name, view.getUint32(index * 4, true)]));
}

/** Put every original byte back (development and tests); the stubs stay in place but are no longer reachable. */
export function restoreGates(memory: GuestMemory, gates: InstalledGates): void {
  for (const patch of [...gates.patches].reverse()) memory.write_memory(new Uint8Array(patch.original), patch.address);
}
