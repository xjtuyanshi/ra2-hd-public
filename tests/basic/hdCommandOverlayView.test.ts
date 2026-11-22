import { describe, expect, it } from 'vitest';
import {
  type CommandStroke,
  createGlyphSpriteCache,
  dashRuns,
  drawBandRectangle,
  drawCommandBuildingGhost,
  drawCommandOverlay,
  drawCommandStrokes,
  drawCommandTexts,
  drawCommandWaypointBadges,
  drawPlacementCells,
  hexToFrameColour,
  hiddenRearBoxEdges,
  parsePlaceArt,
  placementArtDrawable,
  placementCellsDrawable,
  rgb565ToCss,
  spansToPolygon,
  strokeCentre,
  strokeWidth,
} from '../../packages/hd-renderer/src/ui/commandOverlayView';

function recording() {
  const calls: { name: string; args: unknown[]; style: Record<string, unknown> }[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get: (target, name: string) =>
      name in target ? target[name] : (...args: unknown[]) => void calls.push({ name, args, style: { ...state } }),
    set: (target, name: string, value) => ((target[name] = value), true),
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

// The pinned game's flat cell diamond: 29 rows, 4 px wider per row up to 60, then narrower again.
const diamondRows = (): [number, number, number][] => {
  const rows: [number, number, number][] = [];
  for (let k = 0; k < 29; k++) {
    const half = k < 15 ? 2 * (k + 1) : 2 * (29 - k);
    rows.push([30 - half, 30 + half, 30 + k]);
  }
  return rows;
};
const area = (poly: [number, number][]) =>
  Math.abs(
    poly.reduce((sum, [x, y], i) => sum + x * poly[(i + 1) % poly.length]![1] - poly[(i + 1) % poly.length]![0] * y, 0),
  ) / 2;

describe('命令叠加层 HD 绘制', () => {
  it('RGB565 位复制展开与原生帧渲染一致', () => {
    expect(rgb565ToCss(0xffff)).toBe('rgb(255,255,255)');
    expect(rgb565ToCss(0xf800)).toBe('rgb(255,0,0)');
    expect(rgb565ToCss(0x0000)).toBe('rgb(0,0,0)');
  });
  it('拖选框：1 帧像素的边框，按设备像素对齐，颜色不变，限制在裁剪区内', () => {
    const { ctx, calls } = recording();
    drawBandRectangle(
      ctx,
      { x: 380, y: 40, width: 141, height: 101 },
      { x: 0, y: 0, width: 984, height: 618 },
      0xffff,
      2.5,
    );
    const bars = calls.filter((c) => c.name === 'fillRect').map((c) => c.args);
    expect(bars).toHaveLength(4);
    expect(bars[0]).toEqual([950, 100, 353, 3]);
    expect(bars[1]).toEqual([950, 350, 353, 3]);
    expect(calls.find((c) => c.name === 'fillRect')!.style.fillStyle).toBe('rgb(255,255,255)');
    expect(calls.some((c) => c.name === 'clip')).toBe(true);
    const empty = recording();
    drawBandRectangle(empty.ctx, { x: 0, y: 0, width: 0, height: 5 }, { x: 0, y: 0, width: 9, height: 9 }, 0, 2.5);
    expect(empty.calls.filter((c) => c.name === 'fillRect')).toHaveLength(0);
  });
  it('行跨度转多边形：2:1 台阶变成直边，面积保持', () => {
    const polygon = spansToPolygon(diamondRows());
    expect(polygon.length).toBeLessThanOrEqual(8);
    const xs = polygon.map((p) => p[0]),
      ys = polygon.map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([0, 60, 30, 59]);
    expect(area(polygon)).toBeGreaterThan(860);
    expect(area(polygon)).toBeLessThan(940);
    expect(spansToPolygon([])).toEqual([]);
  });
  it('place.json 校验：畸形一律为 null，保留游戏自己的网格', () => {
    const rows = diamondRows();
    const frames = [{ rows }, { rows }, { rows }];
    expect(parsePlaceArt({ version: 1, canvas: { width: 60, height: 59 }, frames })?.frames).toHaveLength(3);
    expect(parsePlaceArt(null)).toBeNull();
    expect(parsePlaceArt({ version: 2, canvas: { width: 60, height: 59 }, frames })).toBeNull();
    expect(parsePlaceArt({ version: 1, canvas: { width: 60, height: 59 }, frames: frames.slice(0, 2) })).toBeNull();
    expect(
      parsePlaceArt({
        version: 1,
        canvas: { width: 60, height: 59 },
        frames: [{ rows: [[1, 2]] }, { rows }, { rows }],
      }),
    ).toBeNull();
  });
  it('网格单元：按颜色各一条路径，两遍绘制的相同单元只画一次，原点为画布中心偏移', () => {
    const art = parsePlaceArt({
      version: 1,
      canvas: { width: 60, height: 59 },
      frames: [
        { rows: diamondRows(), colour: '#00c600' },
        { rows: diamondRows(), colour: '#ee0000' },
        { rows: diamondRows(), colour: '#ee0000' },
      ],
    })!;
    const clip = { x: 0, y: 0, width: 984, height: 618 };
    const cells = [
      { frame: 0, x: 297, y: 209, flags: 0x20600, clip },
      { frame: 0, x: 297, y: 209, flags: 0x10600, clip },
      { frame: 2, x: 267, y: 224, flags: 0x20600, clip },
    ];
    const { ctx, calls } = recording();
    drawPlacementCells(ctx, cells, art, 1);
    const fills = calls.filter((c) => c.name === 'fill');
    // palette.pal 125 / 231 as the 16-bit frame shows them (bits dropped, then replicated).
    expect(fills.map((c) => c.style.fillStyle)).toEqual(['rgb(0,199,0)', 'rgb(239,0,0)']);
    const moves = calls.filter((c) => c.name === 'moveTo').map((c) => c.args);
    expect(moves).toHaveLength(2);
    expect(moves[0]![0]).toBeGreaterThanOrEqual(297 - 30);
    expect(moves[0]![0]).toBeLessThanOrEqual(297 + 30);
    expect(moves[0]![1]).toBeGreaterThanOrEqual(209 - 29 + 30 - 1);
    const none = recording();
    drawCommandOverlay(none.ctx, { rectangles: [], placementCells: cells }, 1, null);
    expect(none.calls.filter((c) => c.name === 'fill')).toHaveLength(0);
  });
  it('网格颜色来自美术清单：565 截断后位复制；没有颜色的旧清单不可绘制，游戏自己的网格保留', () => {
    expect(hexToFrameColour('#00c600')).toBe('rgb(0,199,0)');
    expect(hexToFrameColour('#EE0000')).toBe('rgb(239,0,0)');
    expect(hexToFrameColour('00c600')).toBeNull();
    const rows = diamondRows();
    const old = parsePlaceArt({
      version: 1,
      canvas: { width: 60, height: 59 },
      frames: [{ rows }, { rows }, { rows }],
    });
    expect(old?.frames[0]!.colour).toBeNull();
    expect(placementArtDrawable(old)).toBe(false);
    expect(placementArtDrawable(null)).toBe(false);
    const coloured = parsePlaceArt({
      version: 1,
      canvas: { width: 60, height: 59 },
      // An empty placeholder frame needs no colour.
      frames: [{ rows, colour: '#00c600' }, { rows: [] }, { rows, colour: '#ee0000' }],
    });
    expect(placementArtDrawable(coloured)).toBe(true);
    const clip = { x: 0, y: 0, width: 984, height: 618 };
    const cell = (frame: number) => ({ frame, x: 100, y: 100, flags: 0x20600, clip });
    expect(placementCellsDrawable({ rectangles: [], placementCells: [cell(0), cell(2)] }, coloured)).toBe(true);
    expect(placementCellsDrawable({ rectangles: [], placementCells: [cell(1)] }, coloured)).toBe(false);
    expect(placementCellsDrawable({ rectangles: [], placementCells: [cell(0)] }, old)).toBe(false);
    const { ctx, calls } = recording();
    drawPlacementCells(ctx, [cell(0)], old!, 1);
    expect(calls.filter((c) => c.name === 'fill')).toHaveLength(0);
  });
  it('虚线分段：逐像素按引擎的图案与相位，端点左右交换时相位先加像素数再倒走', () => {
    // YR 0x843128: 5 on, 3 off, twice.
    const pattern = [1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0].map(Boolean);
    expect(dashRuns({ x: 0, y: 0 }, { x: 19, y: 0 }, { pattern, offset: 0 })).toEqual([
      [0, 4],
      [8, 12],
      [16, 19],
    ]);
    // One frame later the game's offset is one less: every dash starts one pixel further along the line.
    expect(dashRuns({ x: 0, y: 0 }, { x: 19, y: 0 }, { pattern, offset: -1 })).toEqual([
      [1, 5],
      [9, 13],
      [17, 19],
    ]);
    // Swapped ends (from.x > to.x), x-major: 0x4C07BC adds max(|dx|, |dy| + 1) = 19 and walks backwards from the
    // left end, which is pixel 19 counted from `from`: index 19 - 19 + i, the same marching direction.
    expect(dashRuns({ x: 19, y: 0 }, { x: 0, y: 0 }, { pattern, offset: 0 })).toEqual([
      [0, 4],
      [8, 12],
      [16, 19],
    ]);
    // y-major swapped line: the advance is |dy| + 1, one more than the last pixel index.
    expect(dashRuns({ x: 2, y: 0 }, { x: 0, y: 9 }, { pattern, offset: 0 })).toEqual([
      [0, 3],
      [7, 9],
    ]);
    expect(dashRuns({ x: 0, y: 0 }, { x: 5, y: 0 }, { pattern: [], offset: 0 })).toEqual([]);
  });
  it('线条：整数设备像素线宽，端点落在对齐后的像素中心、圆头；3x3 端点方块大小固定并对齐设备像素', () => {
    const { ctx, calls } = recording();
    const strokes: CommandStroke[] = [
      { kind: 'fill', colour: 0x0540, rect: { x: 264, y: 284, width: 3, height: 3 } },
      { kind: 'line', colour: 0x0540, from: { x: 266, y: 286 }, to: { x: 296, y: 331 } },
    ];
    drawCommandStrokes(ctx, strokes, 2.5);
    const square = calls.find((c) => c.name === 'fillRect')!;
    expect(square.args).toEqual([660, 710, 8, 8]);
    expect(square.style.fillStyle).toBe('rgb(0,170,0)');
    const stroke = calls.find((c) => c.name === 'stroke')!;
    expect(stroke.style.lineWidth).toBe(3);
    expect(stroke.style.lineCap).toBe('round');
    expect(stroke.style.strokeStyle).toBe('rgb(0,170,0)');
    // Centres of the end pixels, moved onto the centre of the three device pixels the stroke covers there.
    expect(calls.find((c) => c.name === 'moveTo')!.args).toEqual([666.5, 716.5]);
    expect(calls.find((c) => c.name === 'lineTo')!.args).toEqual([741.5, 828.5]);
    // The same line in every view: one whole-number width, never the fractional scale.
    expect([1, 1.8, 2, 2.4, 2.5007, 3, 3.2].map(strokeWidth)).toEqual([1, 2, 2, 2, 3, 3, 3]);
    for (const scale of [2, 2.5007, 3.0004]) {
      const width = strokeWidth(scale);
      for (const v of [0, 7, 266, 1213]) {
        const edge = strokeCentre(v, scale, width) - width / 2;
        expect(Number.isInteger(edge)).toBe(true);
        expect(Math.abs(edge + width / 2 - (v + 0.5) * scale)).toBeLessThanOrEqual(0.5);
      }
    }
  });
  it('横线与竖线：整设备像素的实心条，粗细恒定，不经抗锯齿；单像素线为一个方块', () => {
    const { ctx, calls } = recording();
    drawCommandStrokes(
      ctx,
      [
        { kind: 'line', colour: 0xffff, from: { x: 549, y: 82 }, to: { x: 549, y: 104 } },
        { kind: 'line', colour: 0xffff, from: { x: 30, y: 9 }, to: { x: 21, y: 9 } },
        { kind: 'line', colour: 0xffff, from: { x: 5, y: 5 }, to: { x: 5, y: 5 } },
      ],
      2.5007,
    );
    expect(calls.filter((c) => c.name === 'stroke')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'fillRect').map((c) => c.args)).toEqual([
      [1373, 205, 3, 58],
      [53, 22, 25, 3],
      [12, 12, 3, 3],
    ]);
  });
  it('虚线每段单独描边；rear 过滤按引擎的前后两遍', () => {
    const pattern = [1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0].map(Boolean);
    const line = (rear: boolean): CommandStroke => ({
      kind: 'line',
      rear,
      colour: 0xfd7d,
      from: { x: 0, y: 10 },
      to: { x: 19, y: 10 },
      dash: { pattern, offset: 0 },
    });
    const both = recording();
    drawCommandStrokes(both.ctx, [line(true), line(false)], 2);
    expect(both.calls.filter((c) => c.name === 'fillRect')).toHaveLength(6);
    const front = recording();
    drawCommandStrokes(front.ctx, [line(true), line(false)], 2, false);
    expect(front.calls.filter((c) => c.name === 'fillRect').map((c) => c.args)).toEqual([
      [0, 20, 10, 2],
      [16, 20, 10, 2],
      [32, 20, 8, 2],
    ]);
    // A slanted dashed line keeps square run ends half a pixel beyond its end pixels.
    const slanted = recording();
    drawCommandStrokes(
      slanted.ctx,
      [{ kind: 'line', colour: 0xfd7d, from: { x: 0, y: 0 }, to: { x: 19, y: 38 }, dash: { pattern, offset: 0 } }],
      2,
    );
    expect(slanted.calls.filter((c) => c.name === 'moveTo')).toHaveLength(5);
    expect(slanted.calls.find((c) => c.name === 'stroke')!.style.lineCap).toBe('butt');
    expect(slanted.calls.find((c) => c.name === 'moveTo')!.args).toEqual([0.5, 0]);
  });
  it('建筑选择框：后半部里汇于后下角的三条边被建筑挡住，不画；后上角与前半部保留', () => {
    const edge = (rear: boolean, a: [number, number], b: [number, number]): CommandStroke => ({
      kind: 'line',
      source: 'selection-box',
      rear,
      colour: 0xffff,
      from: { x: a[0], y: a[1] },
      to: { x: b[0], y: b[1] },
    });
    // The construction yard box as journalled on the pinned build (ui2 job, session 2).
    const rear = [
      edge(true, [549, 149], [549, 172]),
      edge(true, [549, 82], [549, 104]),
      edge(true, [579, 187], [549, 172]),
      edge(true, [639, 217], [669, 232]),
      edge(true, [519, 187], [549, 172]),
      edge(true, [459, 217], [429, 232]),
      edge(true, [519, 97], [549, 82]),
      edge(true, [459, 127], [429, 142]),
      edge(true, [579, 97], [549, 82]),
      edge(true, [639, 127], [669, 142]),
    ];
    const front = [
      edge(false, [519, 277], [549, 292]),
      edge(false, [579, 277], [549, 292]),
      edge(false, [549, 269], [549, 292]),
      edge(false, [429, 209], [429, 232]),
    ];
    const hidden = hiddenRearBoxEdges([...rear, ...front]);
    expect([...hidden]).toEqual([rear[0], rear[2], rear[4]]);
    // The same shape drawn by another element is not a box.
    expect(hiddenRearBoxEdges(rear.map((line) => ({ ...line, source: 'rally-line' }))).size).toBe(0);
    const { ctx, calls } = recording();
    drawCommandStrokes(ctx, [...rear, ...front], 1);
    // Three vertical edges remain (bars); the eight slanted ones are strokes.
    expect(calls.filter((c) => c.name === 'stroke')).toHaveLength(8);
    expect(calls.filter((c) => c.name === 'fillRect')).toHaveLength(3);
  });
  it('BitFont 字形、控制组与心灵控制线移动跟随、路径徽章与建造虚影切片按设备分辨率绘制且不使用浏览器字体', () => {
    const { ctx, calls } = recording();
    const glyphSprites: { w: number; h: number }[] = [];
    const createCanvas = (w: number, h: number) => {
      glyphSprites.push({ w, h });
      return {
        width: w,
        height: h,
        getContext: () => ({
          fillStyle: '',
          imageSmoothingEnabled: false,
          imageSmoothingQuality: 'low',
          fillRect() {},
          drawImage() {},
          createImageData: (iw: number, ih: number) => ({ data: new Uint8ClampedArray(iw * ih * 4) }),
          putImageData() {},
        }),
      };
    };
    const cache = createGlyphSpriteCache();
    drawCommandTexts(
      ctx,
      [
        {
          source: 'primary-label',
          text: '主要',
          colour: 0xffe0,
          clip: { x: 0, y: 0, width: 500, height: 400 },
          glyphs: [
            { x: 100, y: 80, width: 10, height: 12, rows: new Array(12).fill(0x1ff) },
            { x: 111, y: 80, width: 10, height: 12, rows: new Array(12).fill(0x2aa) },
          ],
        },
      ],
      2,
      { glyphCache: cache, createCanvas },
    );
    expect(calls.some((c) => c.name === 'fillText' || c.name === 'strokeText')).toBe(false);
    expect(glyphSprites).toEqual([
      { w: 80, h: 96 },
      { w: 80, h: 96 },
    ]);
    expect(calls.filter((c) => c.name === 'drawImage').map((c) => c.args.slice(1))).toEqual([
      [200, 160, 20, 24],
      [222, 160, 20, 24],
    ]);

    // Mind-control wave segments blend smoothly from controller shift (+4, -2) to victim shift (0, +6).
    const mc = recording();
    drawCommandStrokes(
      mc.ctx,
      [
        {
          source: 'mind-control-line',
          owner: 0x10,
          kind: 'fill',
          colour: 0xf81f,
          rect: { x: 99, y: 99, width: 3, height: 3 },
        },
        {
          source: 'mind-control-line',
          owner: 0x10,
          kind: 'fill',
          colour: 0xf81f,
          rect: { x: 199, y: 99, width: 3, height: 3 },
        },
        {
          source: 'mind-control-line',
          owner: 0x10,
          kind: 'line',
          colour: 0xf81f,
          from: { x: 100, y: 100 },
          to: { x: 150, y: 90 },
        },
        {
          source: 'mind-control-line',
          owner: 0x10,
          kind: 'line',
          colour: 0xf81f,
          from: { x: 150, y: 90 },
          to: { x: 200, y: 100 },
        },
      ],
      1,
      false,
      {
        objectShift: (owner) => (owner === 0x10 ? { dx: 4, dy: -2 } : null),
        pointShift: (x, y) => (x === 200 && y === 100 ? { dx: 0, dy: 6 } : null),
      },
    );
    const mcMoves = mc.calls.filter((c) => c.name === 'moveTo').map((c) => c.args);
    const mcLines = mc.calls.filter((c) => c.name === 'lineTo').map((c) => c.args);
    expect(mcMoves[0]).toEqual([104.5, 98.5]);
    expect(mcLines[0]).toEqual([152.5, 92.5]);
    expect(mcMoves[1]).toEqual([152.5, 92.5]);
    expect(mcLines[1]).toEqual([200.5, 106.5]);

    // Waypoint badge from MOUSE.SHA cursor atlas and top/bottom building ghost slices meeting at the same screen anchor.
    const wg = recording();
    drawCommandWaypointBadges(
      wg.ctx,
      [{ shape: 3, frame: 76, x: 200, y: 120, flags: 0x400, owner: 0, group: 'waypoint' }],
      2,
      () => ({ bitmap: {}, rect: { x: 110, y: 86, width: 110, height: 86 }, scale: 2 }),
    );
    expect(wg.calls.find((c) => c.name === 'drawImage')!.args.slice(1)).toEqual([110, 86, 110, 86, 400, 240, 110, 86]);

    const gh = recording();
    gh.ctx.globalAlpha = 1;
    drawCommandBuildingGhost(
      gh.ctx,
      [
        {
          type: 'GAPOWR',
          house: 0,
          colorIndex: 0,
          frame: 0,
          x: 300,
          y: 220,
          flags: 0x604,
          clip: { x: 0, y: 0, width: 800, height: 165 },
        },
        {
          type: 'GAPOWR',
          house: 0,
          colorIndex: 0,
          frame: 0,
          x: 300,
          y: 55,
          flags: 0x604,
          clip: { x: 0, y: 165, width: 800, height: 110 },
        },
      ],
      2,
      () => ({ canvas: {}, offsetX: -43, offsetY: -41, canvasWidth: 142, canvasHeight: 110, width: 84, height: 92 }),
    );
    const ghostDraws = gh.calls.filter((c) => c.name === 'drawImage').map((c) => c.args.slice(1));
    // Both clipped halves place the sprite at the exact same screen coordinates ((300-43)*2=514, (220-41)*2=358).
    expect(ghostDraws).toEqual([
      [514, 358, 168, 184],
      [514, 358, 168, 184],
    ]);
  });

  it('S_TIMER 与 S_MSG 等战场 HUD 文字按矢量字体重绘（保留原词句、颜色、右对齐与半透明底框）', () => {
    const { ctx, calls } = recording();
    drawCommandStrokes(
      ctx,
      [
        {
          source: 'message',
          kind: 'fill',
          colour: 0x0000,
          alpha: 0.6,
          rect: { x: 8, y: 8, width: 120, height: 14 },
        },
      ],
      2.5,
    );
    const transFill = calls.find((c) => c.name === 'fillRect')!;
    expect(transFill.style.globalAlpha).toBeCloseTo(0.6);

    const txt = recording();
    drawCommandTexts(
      txt.ctx,
      [
        {
          source: 'timer',
          text: '闪电风暴： ',
          colour: 0xf800,
          glyphs: [],
          lines: [{ text: '闪电风暴： ', x: 820, y: 580, width: 64, height: 12 }],
        },
        {
          source: 'timer',
          text: '04:59',
          colour: 0xffe0,
          glyphs: [],
          lines: [{ text: '04:59', x: 884, y: 580, width: 32, height: 12 }],
        },
        {
          source: 'message',
          text: '警告：检测到核弹发射井！',
          colour: 0x07e0,
          glyphs: [],
          lines: [{ text: '警告：检测到核弹发射井！', x: 8, y: 10, width: 144, height: 12 }],
        },
      ],
      2.5,
    );
    const textCalls = txt.calls.filter((c) => c.name === 'fillText');
    expect(textCalls).toHaveLength(3);
    expect(textCalls[0]!.args[0]).toBe('闪电风暴： ');
    expect(textCalls[0]!.style.textAlign).toBe('right');
    expect(textCalls[0]!.style.fillStyle).toBe('rgb(255,0,0)');
    expect(textCalls[0]!.args[1]).toBe(Math.round((820 + 64) * 2.5));
    expect(textCalls[1]!.args[0]).toBe('04:59');
    expect(textCalls[1]!.style.textAlign).toBe('right');
    expect(String(textCalls[1]!.style.font)).toContain('DIN Alternate');
    expect(textCalls[2]!.args[0]).toBe('警告：检测到核弹发射井！');
    expect(textCalls[2]!.style.textAlign).toBe('left');
    expect(textCalls[2]!.args[1]).toBe(Math.round(8 * 2.5));
  });
});
