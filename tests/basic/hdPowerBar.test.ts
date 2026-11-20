import { describe, expect, it } from 'vitest';
import { parsePowerArtSide, powerBarFrames } from '../../packages/hd-renderer/src/ui/powerBar';

const rep = (frame: number, n: number) => Array<number>(n).fill(frame);

describe('native power bar slot order (YR 0x63FB20)', () => {
  it('fills empty slots, then surplus, reserve and used from the top', () => {
    expect(powerBarFrames(10, { surplus: 3, reserve: 2, used: 1 })).toEqual([
      ...rep(0, 4),
      ...rep(1, 3),
      ...rep(2, 2),
      ...rep(3, 1),
    ]);
  });
  it('no empty slots when the bands fill the bar; an empty bar is all empty slots', () => {
    expect(powerBarFrames(4, { surplus: 0, reserve: 0, used: 4 })).toEqual(rep(3, 4));
    expect(powerBarFrames(4, { surplus: 0, reserve: 0, used: 0 })).toEqual(rep(0, 4));
  });
  it('an even positive flash counter paints the flash slot in place of the first band slot', () => {
    expect(powerBarFrames(6, { surplus: 3, reserve: 1, used: 1 }, 2)).toEqual([0, 4, 1, 1, 2, 3]);
    expect(powerBarFrames(6, { surplus: 3, reserve: 1, used: 1 }, 3)).toEqual([0, 1, 1, 1, 2, 3]);
    expect(powerBarFrames(6, { surplus: 3, reserve: 1, used: 1 }, 0)).toEqual([0, 1, 1, 1, 2, 3]);
    expect(powerBarFrames(6, { surplus: 3, reserve: 1, used: 1 }, -2)).toEqual([0, 1, 1, 1, 2, 3]);
  });
  it('a flash with no surplus starts the next band at index 1 and can leave a band empty (native quirk)', () => {
    expect(powerBarFrames(5, { surplus: 0, reserve: 3, used: 1 }, 4)).toEqual([0, 4, 2, 2, 3]);
    expect(powerBarFrames(3, { surplus: 0, reserve: 1, used: 2 }, 2)).toEqual([4, 3, 3]);
  });
});

describe('power art manifest', () => {
  const frame = ['#000000 #ff0000', '. #00ff00'];
  const side = { width: 2, height: 2, frames: [frame, frame, frame, frame, frame] };
  it('decodes exact colours and transparent pixels', () => {
    const parsed = parsePowerArtSide(side)!;
    expect(parsed.frames).toHaveLength(5);
    expect(parsed.frames[0]![0]![1]).toEqual([255, 0, 0]);
    expect(parsed.frames[0]![1]![0]).toBeNull();
  });
  it('rejects malformed art so the procedural bar remains', () => {
    expect(parsePowerArtSide(null)).toBeNull();
    expect(parsePowerArtSide({ ...side, frames: [frame] })).toBeNull();
    expect(parsePowerArtSide({ ...side, width: 3 })).toBeNull();
    expect(parsePowerArtSide({ ...side, frames: [['#00 #11', frame[1]], ...side.frames.slice(1)] })).toBeNull();
    expect(parsePowerArtSide({ ...side, width: 65 })).toBeNull();
  });
});
