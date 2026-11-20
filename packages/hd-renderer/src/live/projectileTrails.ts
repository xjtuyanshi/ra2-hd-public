import { LineStrokes, LINE_STROKE_CAPACITY, type LineStroke } from '../lineStrokes';
import type { ShaderNode } from '../tsl';
import { PIXELS_PER_CELL_EDGE } from '../world';
import { beamColor } from './beams';
import { engineAnchor } from './effectSprites';
import type { LiveEffects } from './effects';

/** Native fading line trails are one-pixel painted lines, independent of emissive energy-beam profiles. */
export class ProjectileTrails {
  private readonly strokes: LineStrokes;
  private publication = '';
  constructor(right: ShaderNode, up: ShaderNode, displayScale: ShaderNode) {
    this.strokes = new LineStrokes(right, up, 1 / PIXELS_PER_CELL_EDGE, displayScale);
    this.strokes.mesh.name = 'live-projectile-trails';
  }
  get mesh() {
    return this.strokes.mesh;
  }
  update(effects: LiveEffects | null | undefined, hidden: (x: number, y: number, z: number) => boolean): void {
    const trails = (effects?.lineTrails ?? []).map((trail) => ({
      ...trail,
      segments: trail.segments.filter((s) => !hidden(s.source.x, s.source.y, s.source.z)),
    }));
    const publication = JSON.stringify(trails);
    if (publication === this.publication) return;
    this.publication = publication;
    const strokes: LineStroke[] = [];
    for (const trail of trails) {
      const color = beamColor(trail.color);
      for (const segment of trail.segments) {
        if (strokes.length === LINE_STROKE_CAPACITY) break;
        strokes.push({
          from: engineAnchor(segment.source.x, segment.source.y, segment.source.z),
          to: engineAnchor(segment.target.x, segment.target.y, segment.target.z),
          color,
          alpha: segment.intensity / 255,
        });
      }
      if (strokes.length === LINE_STROKE_CAPACITY) break;
    }
    this.strokes.set(strokes);
  }
  dispose(): void {
    this.strokes.dispose();
  }
}
