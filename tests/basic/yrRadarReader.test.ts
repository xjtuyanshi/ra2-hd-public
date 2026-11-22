import { describe, expect, it, vi } from 'vitest';
import { GAME_RENDER_SHROUD } from '../../src/games/renderState';
import { createByteViewAccessor } from '../../src/games/shared/memoryAccessor';
import { createYrNativeRadarDiscovery } from '../../src/games/yr/nativeHost';
import { createYrRadarReader, YR_RADAR } from '../../src/games/yr/radarReader';
import { YR_SIDEBAR } from '../../src/games/yr/sidebarReader';
import { YR_STARTUP_PAGE_HASH } from '../../src/games/yr/startupPage';
import { YR_STATE_GLOBALS as G, YR_STATE_OFFSETS as O, YR_STATE_VTABLES as V } from '../../src/games/yr/stateReader';
import { drawSidebar, transparentRects } from '../../packages/hd-renderer/src/ui/sidebarView';
import type { ChromeAssets, UiAssets } from '../../packages/hd-renderer/src/ui/uiAssets';
import { hdSidebar } from '../helpers/hdSidebar';

const S = YR_RADAR.singleton;

function radarFixture() {
  const bytes = new Uint8Array(0x100_0000);
  const dv = new DataView(bytes.buffer);
  const i32 = (at: number, v: number) => dv.setInt32(at, v, true);
  const u32 = (at: number, v: number) => dv.setUint32(at, v >>> 0, true);
  const f32 = (at: number, v: number) => dv.setFloat32(at, v, true);
  const u8 = (at: number, v: number) => dv.setUint8(at, v);
  const rect = (at: number, x: number, y: number, w: number, h: number) => {
    [x, y, w, h].forEach((n, idx) => i32(at + idx * 4, n));
  };
  const vector = (at: number, items: number, ptrs: number[]) => {
    u32(at + 4, items);
    i32(at + 8, ptrs.length);
    i32(at + 0x10, ptrs.length);
    ptrs.forEach((p, idx) => u32(items + idx * 4, p));
  };
  const ascii = (at: number, s: string) => bytes.set(new TextEncoder().encode(`${s}\0`), at);
  const wide = (at: number, s: string) =>
    [...s, '\0'].forEach((c, idx) => dv.setUint16(at + idx * 2, c.charCodeAt(0), true));

  const SC = 0xc10000;
  const H0 = 0xc20000;
  const H1 = 0xc50000;
  const HT0 = 0xc80000;
  const HT1 = 0xc81000;
  const RULES = 0xc82000;
  const TERRAIN = 0xc90000;

  u32(YR_SIDEBAR.scenario, SC);
  u32(YR_SIDEBAR.house, H0);
  i32(YR_SIDEBAR.frame, 100);
  u32(YR_RADAR.rules, RULES);
  i32(RULES + 0x88, 4);
  rect(YR_SIDEBAR.sidebarBounds, 984, 158, 168, 586);
  rect(S + YR_RADAR.aperture, 16, 49, 140, 108);
  rect(S + YR_RADAR.mapRect, 20, 53, 132, 100);
  rect(S + YR_RADAR.viewRect, 40, 70, 36, 24);
  f32(S + YR_RADAR.zoomFactor, 2);
  i32(S + YR_RADAR.baseX, 2);
  i32(S + YR_RADAR.baseY, 2);
  i32(S + YR_RADAR.stage, 1);
  i32(S + YR_RADAR.activation, 1);
  i32(S + YR_RADAR.animFrame, 32);
  u8(YR_RADAR.outlineColor, 220);
  u8(YR_RADAR.outlineColor + 1, 210);
  u8(YR_RADAR.outlineColor + 2, 120);

  // 4x2 terrain buffer (baseX=2, baseY=2 -> cell (1,1) maps to bx=2..3, by=0; cell (2,1) maps to bx=3, by=1, etc.)
  u32(S + YR_RADAR.terrainBuffer, TERRAIN);
  i32(S + YR_RADAR.terrainWidth, 4);
  i32(S + YR_RADAR.terrainHeight, 2);
  for (let i = 0; i < 8; i++) {
    u8(TERRAIN + i * 3, 40 + i * 10);
    u8(TERRAIN + i * 3 + 1, 120 + i * 5);
    u8(TERRAIN + i * 3 + 2, 80 + i * 4);
  }

  // Two houses: H0 (local, gold), H1 (enemy, red)
  u32(H0 + O.houseType, HT0);
  i32(H0 + O.houseArrayIndex, 0);
  u8(HT0 + 0x1a5, 1);
  u8(HT0 + 0x1a6, 0);
  u8(H0 + 0x56f9, 255);
  u8(H0 + 0x56fa, 220);
  u8(H0 + 0x56fb, 32);
  wide(H0 + O.houseUIName, '指挥官');
  i32(H0 + 0x53e4, 7);
  i32(H0 + 0x5438, 3);

  u32(H1 + O.houseType, HT1);
  i32(H1 + O.houseArrayIndex, 1);
  u8(HT1 + 0x1a5, 1);
  u8(HT1 + 0x1a6, 0);
  u8(H1 + 0x56f9, 220);
  u8(H1 + 0x56fa, 24);
  u8(H1 + 0x56fb, 24);
  wide(H1 + O.houseUIName, '尤里');
  u8(H1 + O.houseDefeated, 1);
  i32(H1 + 0x53e4, 2);

  vector(G.houses, 0xca0000, [H0, H1]);
  vector(G.technos, 0xca1000, []);
  vector(YR_RADAR.radarEvents, 0xca2000, []);

  const read = createYrRadarReader(() => createByteViewAccessor(bytes), YR_STARTUP_PAGE_HASH)!;
  return { bytes, dv, i32, u32, f32, u8, rect, vector, ascii, wide, H0, H1, TERRAIN, read };
}

describe('YR 1.001 HD radar reader and presentation', () => {
  it('maps open, closing, mode-switch, jammed/emblem, scoreboard and campaign-movie states without writes', () => {
    const f = radarFixture();
    const before = f.bytes.slice();
    expect(f.read()).toMatchObject({
      mode: 'minimap',
      animFrame: 32,
      mapRect: { x: 1004, y: 53, width: 132, height: 100 },
      viewRect: { x: 1024, y: 70, width: 36, height: 24 },
      outlineColor: [220, 210, 120],
    });
    expect(f.bytes.every((b, idx) => b === before[idx])).toBe(true);

    // Stage 3 opening & stage 4/5 mode transition animate frames 1..31
    for (const [stage, animFrame] of [
      [3, 14],
      [2, 27],
      [4, 25],
      [5, 30],
    ] as const) {
      f.i32(S + YR_RADAR.stage, stage);
      f.i32(S + YR_RADAR.animFrame, animFrame);
      expect(f.read()).toMatchObject({ mode: 'anim', animFrame });
    }

    // Jammed / offline emblem
    f.i32(S + YR_RADAR.stage, 1);
    f.i32(S + YR_RADAR.activation, 0);
    expect(f.read()?.mode).toBe('emblem');

    // Campaign movie preserves native radar aperture
    f.i32(S + YR_RADAR.activation, 3);
    expect(f.read()?.mode).toBe('native');

    // Multiplayer kills scoreboard
    f.i32(S + YR_RADAR.activation, 2);
    expect(f.read()?.scoreboard).toEqual({
      playerHeader: 'Player',
      killsHeader: 'Kills',
      rows: [
        { name: '指挥官', kills: 10, color: [255, 220, 32], defeated: false },
        { name: '尤里', kills: 2, color: [160, 160, 160], defeated: true },
      ],
    });
  });

  it('applies visible, fogged and shrouded cell states to 24-bit terrain RGB and caches revision across unchanged polls', () => {
    const f = radarFixture();
    f.i32(YR_RADAR.shroudEnabled, 1);
    // Cells (0..3 x 0..3): make (1,1) visible, (2,1) fogged, rest shrouded
    const cells = new Uint8Array(16).fill(GAME_RENDER_SHROUD.shrouded);
    cells[1 * 4 + 1] = GAME_RENDER_SHROUD.visible;
    cells[1 * 4 + 2] = GAME_RENDER_SHROUD.fogged;
    const shroud = { originX: 0, originY: 0, width: 4, height: 4, cells };

    const first = f.read({ shroud })!;
    expect(first.terrain).not.toBeNull();
    expect(first.terrain!.revision).toBe(1);
    // Pixel (bx=2, by=0): d=0, s=2, u=0 -> cx=1, cy=1 (visible -> exact RGB [60, 130, 88, 255])
    expect(Array.from(first.terrain!.rgba.slice(2 * 4, 3 * 4))).toEqual([60, 130, 88, 255]);
    // Pixel (bx=3, by=1): d=1, s=3, u=1 -> cx=2, cy=1 (fogged -> halved RGB [110>>1, 155>>1, 108>>1, 255] = [55, 77, 54, 255])
    expect(Array.from(first.terrain!.rgba.slice(7 * 4, 8 * 4))).toEqual([55, 77, 54, 255]);
    // Pixel (bx=0, by=0): shrouded -> black [0, 0, 0, 255]
    expect(Array.from(first.terrain!.rgba.slice(0, 4))).toEqual([0, 0, 0, 255]);

    const second = f.read({ shroud })!;
    expect(second.terrain).toBe(first.terrain);
  });

  it('projects building diamonds, unit dots, flash inversion, shroud filtering and rotating radar events', () => {
    const f = radarFixture();
    const BLD = 0xcb0000,
      BTYPE = 0xcb1000,
      UNIT = 0xcb2000,
      UTYPE = 0xcb3000,
      EV = 0xcb4000;

    // 2x2 local building at cell (1, 1), flashing under attack (left=6, divisor=4 -> (6-1)/4 = 1 -> inverted)
    f.u32(BLD, V.building);
    f.u8(BLD + 0x423, 1);
    f.u32(BLD + 0x520, BTYPE);
    f.u32(BLD + 0x21c, f.H0);
    f.i32(BLD + 0x9c, 1 * 256 + 128);
    f.i32(BLD + 0xa0, 1 * 256 + 128);
    f.i32(BLD + 0x174, -1);
    f.i32(BLD + 0x17c, 6);
    f.i32(BTYPE + 0xef0, 3); // YR_FOUNDATION_SIZES[3] = [2, 2]

    // Enemy unit at (2.5, 1.5)
    f.u32(UNIT, V.unit);
    f.u8(UNIT + 0x423, 1);
    f.u32(UNIT + 0x6c4, UTYPE);
    f.u32(UNIT + 0x21c, f.H1);
    f.i32(UNIT + 0x9c, 2 * 256 + 128);
    f.i32(UNIT + 0xa0, 1 * 256 + 128);

    f.vector(G.technos, 0xca1000, [BLD, UNIT]);

    // Active combat radar event (type 0 -> magenta [255,0,255]/[128,0,128])
    f.i32(EV, 0);
    f.i32(EV + 0x04, 70);
    f.i32(EV + 0x08, 54);
    f.f32(EV + 0x0c, 12);
    f.f32(EV + 0x10, 0);
    f.f32(EV + 0x18, 0.5);
    f.u8(EV + 0x3c, 1);
    f.vector(YR_RADAR.radarEvents, 0xca2000, [EV]);

    const r = f.read()!;
    expect(r.blips).toHaveLength(2);
    // Enemy drawn first, local drawn last
    expect(r.blips[0]).toMatchObject({ kind: 'unit', color: [220, 24, 24] });
    expect(r.blips[1]).toMatchObject({
      kind: 'building',
      local: true,
      color: [0, 35, 223],
    });
    expect(r.blips[1]!.points).toHaveLength(4);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]!.brightColor).toEqual([255, 0, 255]);
    expect(r.events[0]!.corners[0]).toEqual({ x: 1000 + 70 + 12, y: 49 + 54 });
  });

  it('discovers native radar terrain pages and suppresses the native radar hole when HD radar art is ready', () => {
    const f = radarFixture();
    const discover = createYrNativeRadarDiscovery(() => createByteViewAccessor(f.bytes));
    expect(discover()).toEqual([{ address: 0xc90000, length: 4096 }]);

    const s = hdSidebar();
    s.radar = f.read();
    const bmp = { width: 504, height: 330 } as ImageBitmap;
    const chrome: ChromeAssets = {
      frame: { width: 800, height: 600 },
      pieces: [{ file: 'sidebar0.png', rect: { x: 0, y: 0, width: 168, height: 600 }, anchor: 'sidebar', bitmap: bmp }],
      radar: {
        file: 'radar.png',
        bitmap: bmp,
        frames: [
          { state: 'frame', rect: { x: 0, y: 0, width: 504, height: 330 } },
          { state: 'logo', rect: { x: 0, y: 0, width: 420, height: 324 } },
        ],
      },
      radarAnim: {
        file: 'radar-anim.png',
        bitmap: bmp,
        frames: [{ frame: 14, rect: { x: 0, y: 0, width: 504, height: 330 } }],
      },
    };
    const assets: UiAssets = {
      cameo: () => null,
      caption: () => null,
      chrome: () => chrome,
      cursor: () => null,
    };
    const rects = transparentRects(s, assets);
    const inside = (x: number, y: number) =>
      rects.some((r) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height);
    // Center of s.layout.radar (644+72, 20+65) is now covered by HD (suppressed on native canvas)!
    expect(inside(716, 85)).toBe(true);

    // Campaign movie mode ('native') preserves the native radar aperture
    s.radar = { ...s.radar!, mode: 'native' };
    expect(
      transparentRects(s, assets).some((r) => 716 >= r.x && 85 >= r.y && 716 < r.x + r.width && 85 < r.y + r.height),
    ).toBe(false);

    // Smoke-test drawSidebar across minimap, anim and scoreboard without throwing
    const calls: string[] = [];
    const ctx = {
      save: () => calls.push('save'),
      restore: () => calls.push('restore'),
      scale: () => {},
      beginPath: () => {},
      closePath: () => {},
      rect: () => {},
      roundRect: () => {},
      clip: () => {},
      fill: () => {},
      stroke: () => {},
      fillRect: () => calls.push('fillRect'),
      strokeRect: () => calls.push('strokeRect'),
      drawImage: () => calls.push('drawImage'),
      moveTo: () => {},
      lineTo: () => {},
      arc: () => {},
      fillText: () => calls.push('fillText'),
      strokeText: () => {},
      measureText: (t: string) => ({ width: t.length * 6 }),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
    } as unknown as CanvasRenderingContext2D;
    s.radar = f.read();
    drawSidebar(ctx, s, assets, { scale: 3, time: 0 });
    expect(calls).toContain('strokeRect');
    s.radar = { ...s.radar!, mode: 'anim', animFrame: 14 };
    drawSidebar(ctx, s, assets, { scale: 3, time: 0 });
    f.i32(S + YR_RADAR.activation, 2);
    s.radar = f.read();
    drawSidebar(ctx, s, assets, { scale: 3, time: 0 });
    expect(calls).toContain('fillText');
  });
});
