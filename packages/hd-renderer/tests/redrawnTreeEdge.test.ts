import { describe, expect, it } from 'vitest';
import { REDRAWN_TREE_EDGE, redrawnTreeEdge } from '../src/ra2/livingTrees';

/** Quadratic B-spline weights of the sprite shader's 3x3 coverage taps (sprites.ts), offset t0 from a texel centre. */
const weights = (t0: number) => [0.5 * (0.5 - t0) ** 2, 0.75 - t0 * t0, 0.5 * (0.5 + t0) ** 2];
/** Coverage of a straight solid edge (texels x <= 0 opaque) at a point d texels right of the last opaque centre. */
function edgeCoverage(d: number): number {
  const k0 = Math.floor(d + 0.5);
  const t0 = d + 0.5 - k0 - 0.5;
  return weights(t0).reduce((sum, w, i) => sum + (k0 + i - 1 <= 0 ? w : 0), 0);
}
const ordinaryEdge = (c: number) => {
  const t = Math.min(Math.max((c - 0.35) / 0.3, 0), 1);
  return t * t * (3 - 2 * t);
};

describe('redrawn tree edge', () => {
  it('leaves the 1x outline as an outer limit about one original texel out, not as the visible contour', () => {
    // Half a texel beyond the art (the original's own pixel boundary) the ordinary edge is already half closed.
    expect(ordinaryEdge(edgeCoverage(0.5))).toBeCloseTo(0.5, 1);
    expect(redrawnTreeEdge(edgeCoverage(0.5))).toBe(1);
    // Grown outline: the page's own alpha decides up to about one texel out (the encoder's limit).
    expect(redrawnTreeEdge(edgeCoverage(0.9))).toBeGreaterThan(0.5);
    expect(ordinaryEdge(edgeCoverage(0.9))).toBe(0);
    // Beyond reach of any original texel nothing is drawn.
    expect(redrawnTreeEdge(edgeCoverage(1.5))).toBe(0);
    expect(redrawnTreeEdge(0)).toBe(0);
  });

  it('does not itself open a one-texel gap of the original (the page alpha must)', () => {
    const holeCentre = 1 - 0.75 * 0.75;
    expect(holeCentre).toBeCloseTo(0.4375, 4);
    expect(redrawnTreeEdge(holeCentre)).toBe(1);
    expect(REDRAWN_TREE_EDGE.from).toBeLessThan(REDRAWN_TREE_EDGE.to);
  });
});
