import { describe, expect, it } from 'vitest';
import {
  PLACEMENT_COLOURS,
  drawBandRectangle,
  drawCommandOverlay,
  drawPlacementCells,
  parsePlaceArt,
  rgb565ToCss,
  spansToPolygon,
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
      frames: [{ rows: diamondRows() }, { rows: diamondRows() }, { rows: diamondRows() }],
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
    expect(fills.map((c) => c.style.fillStyle)).toEqual([PLACEMENT_COLOURS.free, PLACEMENT_COLOURS.blocked]);
    const moves = calls.filter((c) => c.name === 'moveTo').map((c) => c.args);
    expect(moves).toHaveLength(2);
    expect(moves[0]![0]).toBeGreaterThanOrEqual(297 - 30);
    expect(moves[0]![0]).toBeLessThanOrEqual(297 + 30);
    expect(moves[0]![1]).toBeGreaterThanOrEqual(209 - 29 + 30 - 1);
    const none = recording();
    drawCommandOverlay(none.ctx, { rectangles: [], placementCells: cells }, 1, null);
    expect(none.calls.filter((c) => c.name === 'fill')).toHaveLength(0);
  });
});
