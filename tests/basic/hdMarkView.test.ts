import { describe, expect, it } from 'vitest';
import {
  composeMarks,
  createMarkSpriteCache,
  drawCommandMarks,
  latticeAt,
  markLattice,
  markRect,
  marksDrawable,
  parseMarkArt,
  scale2x,
  type CommandMark,
  type DrawnMarkGroup,
  type MarkCanvas,
} from '../../packages/hd-renderer/src/ui/markView';

// Shapes laid out like the pinned game's: a 16x16 pip canvas whose frame 1 is a 4x3 lozenge at (6, 6) and frame 16 a
// 2x2 tick at (7, 6); a 36x4 bar frame (frame 0, full width) and its 18-wide variant (frame 1).
const row = (colours: (string | null)[]) => colours.map((c) => c ?? '.').join(' ');
const border = (width: number) => [
  row(new Array(width).fill('#ffffff')),
  row(Array.from({ length: width }, (_, x) => (x === 0 || x === width - 1 ? '#ffffff' : x % 2 ? '#101010' : '#303030'))),
  row(Array.from({ length: width }, (_, x) => (x === 0 || x === width - 1 ? '#ffffff' : x % 2 ? '#101010' : '#303030'))),
  row(new Array(width).fill('#ffffff')),
];
const manifest = () => ({
  version: 1,
  shapes: [
    {
      id: 'pips',
      width: 16,
      height: 16,
      frames: [
        null,
        { x: 6, y: 6, width: 4, height: 3, rows: ['. #00ff00 #00ff00 .', '#00ff00 #00ff00 #00ff00 #00ff00', '. #008000 #008000 .'] },
        ...new Array(14).fill(null),
        { x: 7, y: 6, width: 2, height: 2, rows: ['#00ff00 #005900', '#00c600 #005900'] },
      ],
    },
    {
      id: 'pipbrd',
      width: 36,
      height: 4,
      frames: [
        { x: 0, y: 0, width: 36, height: 4, rows: border(36) },
        { x: 0, y: 0, width: 18, height: 4, rows: border(18) },
      ],
    },
  ],
});

interface Call {
  name: string;
  args: unknown[];
  fillStyle?: unknown;
}
function fakeCanvas() {
  const made: { width: number; height: number; calls: Call[] }[] = [];
  const createCanvas = (width: number, height: number): MarkCanvas => {
    const calls: Call[] = [];
    made.push({ width, height, calls });
    const ctx = {
      fillStyle: '' as unknown,
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      fillRect(...args: number[]) {
        calls.push({ name: 'fillRect', args, fillStyle: ctx.fillStyle });
      },
      drawImage(...args: unknown[]) {
        calls.push({ name: 'drawImage', args: args.slice(1) });
      },
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {},
    };
    return { width, height, getContext: () => ctx };
  };
  return { made, createCanvas };
}

/** The marks DrawHealthBar issues for a selected vehicle at anchor (ax, ay) with bracket delta 0: frame, then ticks. */
const vehicleBar = (ax: number, ay: number, ticks: number, frame = 16, owner = 0x1000): CommandMark[] => [
  { shape: 1, frame: 0, x: ax + 1, y: ay - 26, flags: 0xe00, owner, anchor: { x: ax, y: ay } },
  ...Array.from({ length: ticks }, (_, i) => ({
    shape: 0,
    frame,
    x: ax - 15 + 2 * i,
    y: ay - 25,
    flags: 0x600,
    owner,
    anchor: { x: ax, y: ay },
  })),
];

describe('战场标记（血条）HD 绘制', () => {
  const art = parseMarkArt(manifest())!;
  it('pips.json 校验：畸形一律为 null；整块不透明的帧是块状美术，带透明角的是异形美术', () => {
    expect(art.shapes).toHaveLength(2);
    expect(art.shapes[0]!.frames[16]!.rectilinear).toBe(true);
    expect(art.shapes[1]!.frames[0]!.rectilinear).toBe(true);
    expect(art.shapes[0]!.frames[1]!.rectilinear).toBe(false);
    // little-endian RGBA words: #00c600 opaque
    expect(art.shapes[0]!.frames[16]!.pixels[2]).toBe(0xff00c600);
    expect(parseMarkArt(null)).toBeNull();
    expect(parseMarkArt({ ...manifest(), version: 2 })).toBeNull();
    const bad = manifest();
    (bad.shapes[1]!.frames[0] as { rows: string[] }).rows[1] = 'x';
    expect(parseMarkArt(bad)).toBeNull();
    const outside = manifest();
    (outside.shapes[1]!.frames[1] as { x: number }).x = 30;
    expect(parseMarkArt(outside)).toBeNull();
    expect(marksDrawable(vehicleBar(100, 100, 3), art)).toBe(true);
    expect(marksDrawable(vehicleBar(100, 100, 3, 17), art)).toBe(false);
    expect(marksDrawable([], null)).toBe(false);
  });
  it('标记位置：居中标志按形状画布的一半偏移，再加帧的裁剪偏移（与引擎一致：刻度紧贴边框内侧）', () => {
    const [frame, tick] = vehicleBar(635, 204, 1);
    expect(markRect(frame!, art)).toEqual({ left: 618, top: 176, width: 36, height: 4 });
    expect(markRect(tick!, art)).toEqual({ left: 619, top: 177, width: 2, height: 2 });
    expect(markRect({ ...tick!, flags: 0 }, art)).toEqual({ left: 627, top: 185, width: 2, height: 2 });
    expect(markRect({ ...tick!, frame: 5 }, art)).toBeNull();
  });
  it('设备像素格：每个刻度同宽，边框四边同粗；非整数倍率下也不出现两种刻度宽度', () => {
    for (const scale of [2, 2.25, 2.5007, 3.0004, 1.8]) {
      const marks: [number, number][] = [[618, 36], ...Array.from({ length: 17 }, (_, i) => [619 + 2 * i, 2] as [number, number])];
      const lattice = markLattice(marks, scale);
      expect(lattice).toMatchObject({ origin: 619, period: 2, span: 34, line: Math.max(1, Math.round(scale)) });
      const widths = new Set<number>();
      for (let i = 0; i < 17; i++) widths.add(latticeAt(lattice, 621 + 2 * i) - latticeAt(lattice, 619 + 2 * i));
      expect([...widths]).toEqual([lattice.pitch]);
      // Left and right frame lines have the same weight.
      expect(latticeAt(lattice, 619) - latticeAt(lattice, 618)).toBe(lattice.line);
      expect(latticeAt(lattice, 654) - latticeAt(lattice, 653)).toBe(lattice.line);
      expect(Math.abs(lattice.pitch - 2 * scale)).toBeLessThanOrEqual(0.5);
    }
    // Ticks without a frame (an unselected object under the pointer) use the same origin and pitch.
    const bare = markLattice([[619, 2], [621, 2], [623, 2]], 2.5);
    expect(bare).toMatchObject({ origin: 619, period: 2, span: 6, pitch: 5 });
    // Rows: frame line, two tick rows, frame line.
    const rows = markLattice([[176, 4], [177, 2], [177, 2]], 2.5);
    expect([176, 177, 178, 179, 180].map((y) => latticeAt(rows, y))).toEqual([-3, 0, 3, 5, 8]);
  });
  it('一个对象的标记合成一张图：块状帧画成格线间的矩形，颜色取自美术；数量与帧号原样使用', () => {
    const { made, createCanvas } = fakeCanvas();
    const marks = vehicleBar(635, 204, 3);
    const placed = marks.map((mark) => {
      const rect = markRect(mark, art)!;
      return { frame: art.shapes[mark.shape]!.frames[mark.frame]!, left: rect.left, top: rect.top };
    });
    const sprite = composeMarks(placed, 2.5, createCanvas);
    // 17 periods of 5 device pixels plus two 3-pixel lines; two tick rows (5) plus two lines.
    expect([sprite.canvas!.width, sprite.canvas!.height]).toEqual([17 * 5 + 6, 5 + 6]);
    expect([sprite.dx, sprite.dy, sprite.originX, sprite.originY]).toEqual([-3, -3, 619, 177]);
    const fills = made[0]!.calls.filter((call) => call.name === 'fillRect');
    // Tick rectangles: bright and dark column of the top row, at 5-pixel pitch.
    const bright = fills.filter((call) => call.fillStyle === 'rgb(0,255,0)').map((call) => call.args);
    expect(bright).toEqual([
      [3, 3, 3, 3],
      [8, 3, 3, 3],
      [13, 3, 3, 3],
    ]);
    const mid = fills.filter((call) => call.fillStyle === 'rgb(0,198,0)').map((call) => call.args);
    expect(mid).toEqual([
      [3, 6, 3, 2],
      [8, 6, 3, 2],
      [13, 6, 3, 2],
    ]);
    // Frame: top line across the whole width, 3 device pixels thick.
    expect(fills[0]!.args).toEqual([0, 0, 91, 3]);
    expect(made[0]!.calls.some((call) => call.name === 'drawImage')).toBe(false);
  });
  it('异形帧（建筑血格）：Scale2x 放大后平滑缩到设备尺寸，每格落在整设备像素上', () => {
    const { made, createCanvas } = fakeCanvas();
    const frame = art.shapes[0]!.frames[1]!;
    const sprite = composeMarks(
      [
        { frame, left: 100, top: 50 },
        { frame, left: 96, top: 48 },
      ],
      2.5,
      createCanvas,
    );
    expect([sprite.canvas!.width, sprite.canvas!.height]).toEqual([20, 13]);
    const draws = made[0]!.calls.filter((call) => call.name === 'drawImage').map((call) => call.args);
    expect(draws).toEqual([
      [10, 5, 10, 8],
      [0, 0, 10, 8],
    ]);
    // 8x source pictures for the two pips.
    expect(made.slice(1).map((canvas) => [canvas.width, canvas.height])).toEqual([
      [32, 24],
      [32, 24],
    ]);
    const doubled = scale2x(frame.pixels, 4, 3);
    // The transparent top-left corner pixel gets its inner quarter filled: a finer step, same colour.
    expect([doubled[0], doubled[1], doubled[8], doubled[9]]).toEqual([0, 0, 0, 0xff00ff00]);
  });
  it('绘制：同一对象连续的标记一组一张缓存图；按“当前呈现位置 − 引擎锚点”整体平移并落在整设备像素', () => {
    const { made, createCanvas } = fakeCanvas();
    const cache = createMarkSpriteCache();
    const draws: unknown[][] = [];
    const ctx = { drawImage: (...args: unknown[]) => void draws.push(args.slice(1)) };
    const marks = [...vehicleBar(635, 204, 17), ...vehicleBar(755, 264, 17, 16, 0x2000), ...vehicleBar(300, 90, 5, 16, 0x3000)];
    const groups: DrawnMarkGroup[] = [];
    drawCommandMarks(ctx, marks, art, 2.5, cache, createCanvas, null, groups);
    // Two full bars share one picture; the five-tick bar is another.
    expect(made).toHaveLength(2);
    expect(cache.sprites.size).toBe(2);
    expect(draws).toEqual([
      [Math.round(619 * 2.5) - 3, Math.round(177 * 2.5) - 3],
      [Math.round(739 * 2.5) - 3, Math.round(237 * 2.5) - 3],
      [Math.round(284 * 2.5) - 3, Math.round(63 * 2.5) - 3],
    ]);
    expect(groups.map((group) => group.owner)).toEqual([0x1000, 0x2000, 0x3000]);
    // The view presents the first object 3.3 px right and 1.1 px down of where the game drew it.
    draws.length = 0;
    const presented = (owner: number, anchor: { x: number; y: number }) =>
      owner === 0x1000 ? { x: anchor.x + 3.3, y: anchor.y + 1.1 } : null;
    drawCommandMarks(ctx, marks, art, 2.5, cache, createCanvas, presented);
    expect(draws[0]).toEqual([Math.round(622.3 * 2.5) - 3, Math.round(178.1 * 2.5) - 3]);
    expect(draws[1]).toEqual([Math.round(739 * 2.5) - 3, Math.round(237 * 2.5) - 3]);
    expect(made).toHaveLength(2);
    // Another scale rebuilds the pictures.
    drawCommandMarks(ctx, marks, art, 2, cache, createCanvas);
    expect(made).toHaveLength(4);
    // The same marks issued twice in one frame (the game does this for a selected building) are one picture.
    const before = made.length;
    const twice = vehicleBar(100, 100, 4, 16, 0x4000);
    drawCommandMarks(ctx, [...twice, ...twice], art, 2, cache, createCanvas);
    drawCommandMarks(ctx, twice, art, 2, cache, createCanvas);
    expect(made.length).toBe(before + 1);
    // A mark without art is left out; nothing is invented for it.
    draws.length = 0;
    drawCommandMarks(ctx, [{ shape: 0, frame: 3, x: 1, y: 1, flags: 0x600, owner: 9 }], art, 2, cache, createCanvas);
    expect(draws).toHaveLength(0);
  });
  it('乘客弹药空槽与实槽共用格线；同一对象的血条、乘客格与老兵章分组独立合成，迷雾照度与闪烁透明度按标志生效', () => {
    const pips2Manifest = {
      version: 1,
      shapes: [
        ...manifest().shapes,
        {
          id: 'pips2',
          width: 8,
          height: 8,
          frames: [
            // Frame 0: 4x4 hollow black frame (transparent 2x2 middle)
            {
              x: 2,
              y: 2,
              width: 4,
              height: 4,
              rows: [
                '#000000 #000000 #000000 #000000',
                '#000000 . . #000000',
                '#000000 . . #000000',
                '#000000 #000000 #000000 #000000',
              ],
            },
            // Frame 1: 4x4 filled pip
            {
              x: 2,
              y: 2,
              width: 4,
              height: 4,
              rows: [
                '#000000 #000000 #000000 #000000',
                '#000000 #00ff00 #00ff00 #000000',
                '#000000 #00ff00 #00ff00 #000000',
                '#000000 #000000 #000000 #000000',
              ],
            },
          ],
        },
      ],
    };
    const fullArt = parseMarkArt(pips2Manifest)!;
    // Hollow 4x4 box has an opaque perimeter, so it shares the block lattice with filled 4x4 pips.
    expect(fullArt.shapes[2]!.frames[0]!.rectilinear).toBe(true);
    expect(fullArt.shapes[2]!.frames[1]!.rectilinear).toBe(true);

    const { createCanvas } = fakeCanvas();
    const cache = createMarkSpriteCache();
    const recorded: { x: number; y: number; alpha: number }[] = [];
    const ctx = {
      globalAlpha: 1,
      drawImage(_img: never, x: number, y: number) {
        recorded.push({ x, y, alpha: this.globalAlpha });
      },
    };
    const groups: DrawnMarkGroup[] = [];
    const marks: CommandMark[] = [
      ...vehicleBar(200, 150, 5, 16, 0x5000),
      { shape: 2, frame: 1, x: 188, y: 154, flags: 0x601, owner: 0x5000, anchor: { x: 200, y: 150 }, group: 'unit-pips' },
      { shape: 2, frame: 0, x: 192, y: 154, flags: 0x600, owner: 0x5000, anchor: { x: 200, y: 150 }, group: 'unit-pips' },
      { shape: 0, frame: 1, x: 212, y: 154, flags: 0xe00, owner: 0x5000, anchor: { x: 200, y: 150 }, group: 'veterancy' },
      { shape: 3, frame: 76, x: 300, y: 200, flags: 0x400, owner: 0, group: 'waypoint' },
    ];
    expect(marksDrawable(marks, fullArt)).toBe(true);
    drawCommandMarks(ctx, marks, fullArt, 2.5, cache, createCanvas, null, groups, () => 0.5);
    expect(groups.map((g) => g.group ?? 'health-bar')).toEqual(['health-bar', 'unit-pips', 'veterancy']);
    // Health-bar width stays 17 * 5 + 6 = 91 device px, unaffected by unit-pips below the hull.
    expect(groups[0]!.width).toBe(91);
    // Blinking medic/repair pip flag 0x1 applies 0.75 alpha and restores globalAlpha afterwards.
    expect(recorded.map((r) => r.alpha)).toEqual([1, 0.75, 1]);
    expect(ctx.globalAlpha).toBe(1);
  });
});
