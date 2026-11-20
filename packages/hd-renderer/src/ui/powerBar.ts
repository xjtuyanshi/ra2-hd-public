/** Native frames of POWERP.SHP: empty slot, surplus, reserve, used, flash. */
export const POWER_FRAME = { empty: 0, surplus: 1, reserve: 2, used: 3, flash: 4 } as const;

/**
 * Frame of every slot the native power draw (YR 1.001 0x63FB20) paints, from the top slot down, one entry per 3 px
 * pitch. Empty slots come first, then the optional flash slot (counter above zero and even), then the surplus, reserve
 * and used bands. The first non-empty band loop starts at index 1 after a flash, and only a band that exists clears
 * that start index: a flash with no surplus therefore also shortens the reserve band (0x63FC8A..0x63FD4E). The list
 * can be one entry longer than `slots`, exactly as the native bar then paints one slot past its last.
 */
export function powerBarFrames(
  slots: number,
  bands: { surplus: number; reserve: number; used: number },
  flashCounter = 0,
): number[] {
  const frames: number[] = [];
  const empty = slots - bands.used - bands.reserve - bands.surplus;
  for (let i = 0; i < empty; i++) frames.push(POWER_FRAME.empty);
  let start = 0;
  if (flashCounter > 0 && flashCounter % 2 === 0) {
    frames.push(POWER_FRAME.flash);
    start = 1;
  }
  const band = (count: number, frame: number) => {
    if (count <= 0) return;
    for (let i = start; i < count; i++) frames.push(frame);
    start = 0;
  };
  band(bands.surplus, POWER_FRAME.surplus);
  band(bands.reserve, POWER_FRAME.reserve);
  band(bands.used, POWER_FRAME.used);
  return frames;
}

/** Decoded power slot art of one side: five frames of `width` x `height` colour rows. */
export interface PowerArtManifest {
  version?: unknown;
  sides?: unknown;
}

export interface PowerArt {
  width: number;
  height: number;
  frames: CanvasImageSource[];
}

type Rgb = readonly [number, number, number] | null;

/** Parse one side of `_ui/power/power.json`; null for anything malformed so the procedural bar stays. */
export function parsePowerArtSide(value: unknown): { width: number; height: number; frames: Rgb[][][] } | null {
  if (!value || typeof value !== 'object') return null;
  const side = value as { width?: unknown; height?: unknown; frames?: unknown };
  const { width, height } = side;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 64 ||
    height > 16 ||
    !Array.isArray(side.frames) ||
    side.frames.length < 5
  )
    return null;
  const frames: Rgb[][][] = [];
  for (const rows of side.frames.slice(0, 5) as unknown[]) {
    if (!Array.isArray(rows) || rows.length !== height) return null;
    const decoded: Rgb[][] = [];
    for (const row of rows as unknown[]) {
      if (typeof row !== 'string') return null;
      const cells = row.split(' ');
      if (cells.length !== width) return null;
      const out: Rgb[] = [];
      for (const cell of cells) {
        if (cell === '.') out.push(null);
        else if (/^#[0-9a-f]{6}$/i.test(cell))
          out.push([parseInt(cell.slice(1, 3), 16), parseInt(cell.slice(3, 5), 16), parseInt(cell.slice(5, 7), 16)]);
        else return null;
      }
      decoded.push(out);
    }
    frames.push(decoded);
  }
  return { width, height, frames };
}
