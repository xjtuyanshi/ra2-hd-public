/**
 * Switch of the anti-aliased sprite magnification (`?hd-spriteaa=1`, pixelArtCoverage.ts, ra2/sprites.ts). Plain
 * state without three, so the page bridge can set it before the renderer is loaded; the sprite shaders read it
 * through one shared uniform, so switching it (`__hdBridge.spriteAa(0|1)`) changes the next frame without a rebuild.
 */
let level = 0;
const listeners = new Set<(level: number) => void>();

/**
 * 1: anti-aliased silhouettes, house paint and sharp-bilinear indexed art; 2: also B-spline-smoothed material normals
 * (relighting); 0: the established look.
 */
export function setSpriteAntialias(value: number): void {
  const next = value >= 2 ? 2 : value > 0 ? 1 : 0;
  if (next === level) return;
  level = next;
  for (const listener of listeners) listener(level);
}

export function spriteAntialias(): number {
  return level;
}

/** Called now and on every change; returns the unsubscribe. */
export function onSpriteAntialias(listener: (level: number) => void): () => void {
  listeners.add(listener);
  listener(level);
  return () => listeners.delete(listener);
}

/** `?hd-spriteaa=1` (or `on`): the pilot is opted in; `2` adds the smoothed material normals. */
export function parseSpriteAntialias(value: string | null): number {
  return value === '2' ? 2 : value === '1' || value === 'on' ? 1 : 0;
}
