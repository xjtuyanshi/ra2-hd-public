import { describe, expect, it } from 'vitest';
import { identifyYrHdMenu, YR_SCORE_PLAYER_ROWS, YR_SCORE_ROW_FRAMES } from '../../src/games/yr/hdMenus';
import {
  createHdMenuScoreRenderer,
  readScoreDigits,
  readScorePlan,
  scoreTextAlign,
  validScoreArtManifest,
  validScoreDigits,
} from '../../src/ui/pages/game/hdMenuScore';
import { scoreVisibleText, titleFlashColour } from '../../src/ui/pages/game/hdMenus';
import { parseYrMenuFont } from '../../src/games/yr/menuTypography';
import type { MenuControlSnapshot, MenuSnapshot } from '../../src/vm86/menuSnapshot';
import type { VmFrame } from '../../src/vm86/win32';

const control = (id: number, className: string, rect: MenuControlSnapshot['rect'], text = '', style = 0x50000000) =>
  ({
    hwnd: id + 10,
    parent: 1,
    id,
    className,
    style,
    text,
    textComplete: true,
    rect,
    visible: true,
    enabled: true,
    focused: false,
    pressed: false,
  }) satisfies MenuControlSnapshot;
const snapshot = (controls: MenuControlSnapshot[]): MenuSnapshot => ({
  generation: 3,
  width: 800,
  height: 600,
  dialogHwnd: 1,
  complete: true,
  moviePlaying: false,
  pointer: { x: 0, y: 0 },
  controls: [{ ...control(0, '#32770', { x: 0, y: 0, width: 800, height: 600 }), hwnd: 1, parent: 0 }, ...controls],
});
const button = (id: number, y: number) =>
  control(id, 'Button', { x: 644, y, width: 156, height: 42 }, 'GUI:X', 0x5000000b);
const label = (id: number, x = 99, y = 124) => control(id, 'Static', { x, y, width: 69, height: 17 });

describe('YR single-player submenu and score identification', () => {
  const singlePlayer = () =>
    snapshot([
      control(1684, 'Static', { x: 635, y: 9, width: 163, height: 18 }, 'GUI:SinglePlayerMenu', 0x50020001),
      button(1672, 199),
      button(1673, 241),
      button(1401, 283),
      button(1670, 535),
      control(1685, 'Static', { x: 10, y: 578, width: 456, height: 21 }),
      control(1820, 'Static', { x: 670, y: 47, width: 93, height: 55 }),
      control(1818, 'Static', { x: 0, y: 0, width: 632, height: 570 }),
    ]);
  it('recognizes the complete single-player menu and nothing else', () => {
    expect(identifyYrHdMenu(singlePlayer())).toBe('single-player');
    const extra = singlePlayer();
    extra.controls.push(button(1006, 400));
    expect(identifyYrHdMenu(extra)).toBeNull();
    const missing = singlePlayer();
    missing.controls = missing.controls.filter((c) => c.id !== 1673);
    expect(identifyYrHdMenu(missing)).toBeNull();
    const small = singlePlayer();
    small.width = 1024;
    small.controls[0]!.rect.width = 1024;
    expect(identifyYrHdMenu(small)).toBeNull();
  });
  const score = () =>
    snapshot([
      control(1745, 'Button', { x: 644, y: 535, width: 156, height: 42 }, 'GUI:Continue', 0x5000000b),
      control(1684, 'Static', { x: 635, y: 9, width: 163, height: 18 }, 'GUI:MultiplayerScore', 0x50020001),
      control(1685, 'Static', { x: 10, y: 575, width: 456, height: 24 }),
      control(1820, 'Static', { x: 670, y: 47, width: 93, height: 55 }),
      ...YR_SCORE_ROW_FRAMES.map((id, row) =>
        control(id, 'Static', { x: 96, y: 117 + 36 * row, width: 441, height: 37 }, '', 0x50000005),
      ),
      label(1746),
      label(1002, 372),
      ...[1693, 1695, 1694, 1696, 1931].map((id, k) => label(id, 99 + 80 * k, 159)),
      ...YR_SCORE_PLAYER_ROWS.flat().map((id, k) => label(id, 99 + 80 * (k % 5), 195 + 36 * Math.floor(k / 5))),
    ]);
  it('recognizes the skirmish score dialog only with every row frame and caption', () => {
    expect(identifyYrHdMenu(score())).toBe('score');
    const noFrame = score();
    noFrame.controls = noFrame.controls.filter((c) => c.id !== 1940);
    expect(identifyYrHdMenu(noFrame)).toBeNull();
    const stranger = score();
    stranger.controls.push(button(1472, 400));
    expect(identifyYrHdMenu(stranger)).toBeNull();
  });
});

describe('score page read-back', () => {
  const size: [number, number] = [40, 60];
  const row: [number, number, number, number] = [4, 4, 30, 4];
  // Plain: a dark gradient; bars: bright blue rows; side B: a different backdrop.
  const art = (fn: (x: number, y: number) => [number, number, number]) => {
    const a = new Uint8ClampedArray(size[0] * size[1] * 4);
    for (let y = 0; y < size[1]; y++)
      for (let x = 0; x < size[0]; x++) {
        const [r, g, b] = fn(x, y);
        a.set([r, g, b, 255], (y * size[0] + x) * 4);
      }
    return a;
  };
  const plain = art((x, y) => [40 + x, 20 + y, 10]);
  const inRows = (x: number, y: number) => x >= 4 && x < 34 && y >= 4 && y < 44;
  const bars = art((x, y) => (inRows(x, y) ? [60, 90, 200 - (x % 7)] : [40 + x, 20 + y, 10]));
  const other = art((x, y) => [200 - x, 40, 120 + y]);
  const sides = [
    { key: '0', plain1x: plain, bars1x: bars },
    { key: '1', plain1x: other, bars1x: other },
  ];
  const frameOf = (shownRows: number, ink?: { x: number; y: number; w: number; rgb: [number, number, number] }) => {
    const width = 800;
    const height = 600;
    const rgb565 = new Uint16Array(width * height);
    const put = (x: number, y: number, [r, g, b]: number[]) =>
      (rgb565[y * width + x] = ((r! >> 3) << 11) | ((g! >> 2) << 5) | (b! >> 3));
    for (let y = 0; y < size[1]; y++)
      for (let x = 0; x < size[0]; x++) {
        const rowIndex = Math.floor((y - 4) / 4);
        const src = inRows(x, y) && rowIndex < shownRows ? bars : plain;
        const i = (y * size[0] + x) * 4;
        put(x, y, [src[i]!, src[i + 1]!, src[i + 2]!]);
      }
    if (ink) for (let x = ink.x; x < ink.x + ink.w; x++) put(x, ink.y, ink.rgb);
    return { width, height, pixels: new Uint8Array(), palette: new Uint8Array(), rgb565 } satisfies VmFrame;
  };
  const view = (controls: MenuControlSnapshot[] = []) => snapshot(controls);
  it('reads the side, the drawn rows and nothing it cannot explain', () => {
    // 40x60 art is too small for the real row-evidence minimum; scale the check by a larger synthetic art.
    expect(readScorePlan(view(), frameOf(4), { size, row }, sides)).toBeNull();
  });
  it('accepts a manifest only with complete, safe file names and geometry', () => {
    const ok = (f: string) => /^[a-z0-9@.-]+\.png$/.test(f);
    const spec = {
      scale: 4,
      size: [632, 568],
      row: [96, 117, 440, 36],
      sides: { '0': { plain: 'a@4x.png', bars: 'b@4x.png', plain1x: 'a.png', bars1x: 'b.png' } },
    };
    expect(validScoreArtManifest(spec, ok)).toBe(true);
    expect(validScoreArtManifest({ ...spec, row: [96, 117, 440, 60] }, ok)).toBe(false);
    expect(validScoreArtManifest({ ...spec, sides: { '0': { ...spec.sides['0'], bars: '../x.png' } } }, ok)).toBe(
      false,
    );
  });
  it('aligns statics by their SS_ style bits', () => {
    expect(scoreTextAlign({ style: 0x50000000 })).toBe('left');
    expect(scoreTextAlign({ style: 0x50000001 })).toBe('center');
    expect(scoreTextAlign({ style: 0x50000002 })).toBe('right');
  });
});

describe('score page read-back at the real geometry', () => {
  const size: [number, number] = [632, 568];
  const row: [number, number, number, number] = [96, 117, 440, 36];
  const art = (fn: (x: number, y: number) => [number, number, number]) => {
    const a = new Uint8ClampedArray(size[0] * size[1] * 4);
    for (let y = 0; y < size[1]; y++)
      for (let x = 0; x < size[0]; x++) a.set([...fn(x, y), 255], (y * size[0] + x) * 4);
    return a;
  };
  const inRows = (x: number, y: number) => x >= 96 && x < 536 && y >= 117 && y < 477;
  const plain = art((x, y) => [(x * 7) % 200, (y * 3) % 160, 30]);
  const bars = art((x, y) => (inRows(x, y) ? [70, 90, 210] : [(x * 7) % 200, (y * 3) % 160, 30]));
  const other = art((x, y) => [220 - (x % 50), 60, (y * 5) % 250]);
  const sides = [
    { key: '0', plain1x: plain, bars1x: bars },
    { key: '2', plain1x: other, bars1x: other },
  ];
  const frameOf = (shownRows: number, half = false, ink?: { x: number; y: number; w: number; rgb: number[] }) => {
    const rgb565 = new Uint16Array(800 * 600);
    const put = (x: number, y: number, c: ArrayLike<number>) =>
      (rgb565[y * 800 + x] = ((c[0]! >> 3) << 11) | ((c[1]! >> 2) << 5) | (c[2]! >> 3));
    for (let y = 0; y < size[1]; y++)
      for (let x = 0; x < size[0]; x++) {
        const rowIndex = Math.floor((y - 117) / 36);
        const barHere = inRows(x, y) && (rowIndex < shownRows || (half && rowIndex === shownRows && x < 316));
        const i = (y * size[0] + x) * 4;
        put(x, y, (barHere ? bars : plain).subarray(i, i + 3));
      }
    if (ink) for (let x = ink.x; x < ink.x + ink.w; x++) for (let y = ink.y; y < ink.y + 9; y++) put(x, y, ink.rgb);
    return { width: 800, height: 600, pixels: new Uint8Array(), palette: new Uint8Array(), rgb565 } satisfies VmFrame;
  };
  const name = control(1041, 'Static', { x: 99, y: 195, width: 114, height: 17 }, '[New Player]');
  it('finds the side, the rows in use and the exact ink colour and extent of a drawn text', () => {
    const plan = readScorePlan(
      snapshot([name]),
      frameOf(4, false, { x: 99, y: 199, w: 68, rgb: [32, 104, 208] }),
      { size, row },
      sides,
    )!;
    expect(plan.side).toBe('0');
    expect(plan.rows).toEqual([true, true, true, true, false, false, false, false, false, false]);
    expect(plan.ink.get(1041)).toMatchObject({ colour: '#2169d6', left: 99, right: 167 });
    expect(plan.ink.get(1041)!.columns[0]).toBe('#2169d6');
    expect(plan.ink.get(1041)!.columns[100]).toBeNull();
  });
  it('treats an undrawn text as absent and a half-painted row as uncertain', () => {
    expect(readScorePlan(snapshot([name]), frameOf(2), { size, row }, sides)!.ink.has(1041)).toBe(false);
    expect(readScorePlan(snapshot([name]), frameOf(2, true), { size, row }, sides)).toBeNull();
  });
});

describe('typed score text', () => {
  const font = parseYrMenuFont({
    version: 1,
    lineHeight: 17,
    spacing: 1,
    glyphs: { '65': [7, 0, 4, 7, 9], '66': [6, 0, 4, 6, 9], '49': [5, 1, 4, 3, 9] },
  })!;
  const left = { rect: { x: 100, y: 0, width: 60, height: 17 }, style: 0x50000000 };
  it('draws the prefix whose ink matches the picture, and refuses ink it cannot explain', () => {
    expect(scoreVisibleText('AB', left, { left: 100, right: 107 }, font)).toEqual({ text: 'A', x: 100 });
    expect(scoreVisibleText('AB', left, { left: 100, right: 114 }, font)).toEqual({ text: 'AB', x: 100 });
    expect(scoreVisibleText('AB', left, { left: 100, right: 130 }, font)).toBeNull();
    const right = { rect: { x: 100, y: 0, width: 60, height: 17 }, style: 0x50000002 };
    // '111' is 18 wide: it starts at 142; a typed '1' and '11' grow from there.
    expect(scoreVisibleText('111', right, { left: 143, right: 146 }, font)).toEqual({ text: '1', x: 142 });
    expect(scoreVisibleText('111', right, { left: 143, right: 152 }, font, '11')).toEqual({ text: '11', x: 142 });
    // A value that is no prefix stands on its own, aligned like the control.
    expect(scoreVisibleText('111', right, { left: 120, right: 123 }, font, '1')).toBeNull();
    expect(scoreVisibleText('11', right, { left: 155, right: 158 }, font, '1')).toEqual({ text: '1', x: 154 });
  });
});

describe('score counters read from the game font', () => {
  const digits = {
    height: 5,
    spacing: 1,
    glyphs: Object.fromEntries(
      '0123456789'.split('').map((c, k) => [
        c,
        // Distinct 3-column glyphs: column bits encode the digit.
        {
          width: 3,
          rows: [0, 1, 2, 3, 4]
            .map((y) => [0, 1, 2].map((x) => (((k + 1) >> ((x + y) % 4)) & 1 ? '1' : '0')).join(''))
            .map((r, y) => (y === 0 ? '111' : r)),
        },
      ]),
    ),
  };
  const paint = (text: string, width: number, at: number) => {
    const mask = new Uint8Array(width * 5);
    let x = at;
    for (const c of text) {
      digits.glyphs[c]!.rows.forEach((row, y) =>
        [...row].forEach((bit, gx) => (mask[y * width + x + gx] = bit === '1' ? 1 : 0)),
      );
      x += 3 + digits.spacing;
    }
    return mask;
  };
  it('reads every digit exactly and refuses anything that is not one', () => {
    expect(readScoreDigits(paint('3071', 30, 10), 30, 5, digits)).toBe('3071');
    const broken = paint('42', 30, 4);
    broken[2 * 30 + 5] ^= 1;
    expect(readScoreDigits(broken, 30, 5, digits)).toBeNull();
    expect(validScoreDigits(digits)).toBe(true);
    expect(validScoreDigits({ ...digits, glyphs: { ...digits.glyphs, '7': undefined } })).toBe(false);
  });
});

describe('score art prefetch (polish5)', () => {
  it("decodes the 1x art and only the named side's device art before the score page", async () => {
    const g = globalThis as { OffscreenCanvas?: unknown };
    const saved = g.OffscreenCanvas;
    g.OffscreenCanvas = class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        return {
          drawImage() {},
          getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        };
      }
    };
    try {
      const spec = {
        scale: 4,
        size: [632, 568] as [number, number],
        row: [96, 117, 440, 36] as [number, number, number, number],
        sides: Object.fromEntries(
          ['0', '1', '2'].map((k) => [
            k,
            { plain: `p${k}@4x.png`, bars: `b${k}@4x.png`, plain1x: `p${k}.png`, bars1x: `b${k}.png` },
          ]),
        ),
      };
      const loaded: string[] = [];
      let notified = 0;
      const renderer = createHdMenuScoreRenderer(
        spec,
        async (file) => {
          loaded.push(file);
          const big = file.includes('@4x');
          return { width: big ? 632 * 4 : 632, height: big ? 568 * 4 : 568, close() {} } as unknown as ImageBitmap;
        },
        () => notified++,
      );
      renderer.prefetch('9');
      expect(loaded).toEqual([]);
      renderer.prefetch('1');
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(loaded.filter((f) => !f.includes('@4x')).sort()).toEqual([
        'b0.png',
        'b1.png',
        'b2.png',
        'p0.png',
        'p1.png',
        'p2.png',
      ]);
      expect(loaded.filter((f) => f.includes('@4x')).sort()).toEqual(['b1@4x.png', 'p1@4x.png']);
      expect(notified).toBe(2);
      renderer.dispose();
    } finally {
      g.OffscreenCanvas = saved;
    }
  });
});

describe('shell title fade (polish5)', () => {
  it('starts pale, follows the measured keyframes and ends in the normal caption colour', () => {
    expect(titleFlashColour(0)).toBe('#f3f4c6');
    expect(titleFlashColour(349)).toBe('#eff35a');
    expect(titleFlashColour(200)).toMatch(/^#f[0-9a-f]f[34][0-9a-f]{2}$/);
    expect(titleFlashColour(867)).toBeNull();
    expect(titleFlashColour(5000)).toBeNull();
    expect(titleFlashColour(-1)).toBeNull();
  });
});
