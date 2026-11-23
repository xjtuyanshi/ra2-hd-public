import type { ShaderNode } from '../tsl';
import type { MapObject } from '../../../ra2-assets/src/manifest';

/**
 * Cache kind 'tree' means TerrainType, including rocks and posts. Only the stock tree families are safe to bend;
 * unknown/modded terrain stays rigid until its class can be supplied explicitly. No art/height heuristic.
 */
export function isLivingTree(object: Pick<MapObject, 'kind' | 'type'>): boolean {
  return object.kind === 'tree' && /^(?:TREE\d{2}|TIBTRE\d{2})$/i.test(object.type);
}

/** Only ordinary upright foliage may borrow the lawn grade. None also covers stock TIBTRE ore trees. */
export function treeToneEligible(
  wind: boolean,
  flat: boolean,
  exempt: boolean,
  none: boolean,
  converter: boolean,
  paint: boolean,
): boolean {
  return wind && !flat && !exempt && !none && !converter && !paint;
}

/** Instance-uniform shader twin of treeToneEligible; no per-pixel art classification or texture reads. */
export function treeToneEligibleNode(
  wind: ShaderNode,
  flat: ShaderNode,
  exempt: ShaderNode,
  none: ShaderNode,
  converter: ShaderNode,
  paint: ShaderNode,
): ShaderNode {
  return wind
    .greaterThan(0.5)
    .and(flat.lessThan(0.5))
    .and(exempt.lessThan(0.5))
    .and(none.lessThan(0.5))
    .and(converter.lessThan(0.5))
    .and(paint.lessThan(0.5));
}

/**
 * Silhouette edge of a living tree on a redrawn (supersampled, scale > 2) map page, from the quadratic B-spline coverage
 * of the original 1x mask. Ordinary art takes smoothstep(0.35, 0.65): the smoothed original outline itself. Redrawn tree
 * pages carry their own soft leaf alpha, encoded inside the original outline grown by one original texel and with the
 * original's see-through gaps transparent (look_research/tree_install, round 2). Cutting that alpha again at the 1x
 * outline replaced the painted leaf edges with one smooth closed contour (owner: "cut-out", "pasted on the lawn"), so
 * here the 1x mask is only the outer limit: the edge is open wherever coverage reaches 0.2, which a straight solid
 * edge gives about half an original texel outside it (one tap of weight 1/8 = 0.125 lies a full texel out), and is
 * closed where no original texel lies within reach. A one-texel gap of the original keeps coverage 0.44 at its centre,
 * so the gap must be transparent in the page itself (it is: the encoder clears it).
 */
export const REDRAWN_TREE_EDGE = { from: 0.02, to: 0.2 } as const;

/** CPU twin of the redrawn-tree edge (tests, offline boards). */
export function redrawnTreeEdge(coverage: number): number {
  const t = Math.min(
    Math.max((coverage - REDRAWN_TREE_EDGE.from) / (REDRAWN_TREE_EDGE.to - REDRAWN_TREE_EDGE.from), 0),
    1,
  );
  return t * t * (3 - 2 * t);
}
