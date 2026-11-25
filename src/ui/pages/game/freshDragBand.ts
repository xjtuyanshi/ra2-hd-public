import type { GameCommandOverlay } from '../../../games/renderState';

type Point = Readonly<{ x: number; y: number }>;

/**
 * Presentation only: the guest must first confirm a drag rectangle at this press's origin. Its colour, clipping and
 * inclusive-pixel convention remain authoritative; only the endpoint follows local input. Never posts guest input.
 */
export class FreshDragBand {
  private down = false;
  private observed = false;
  private confirmed = false;
  private startX = 0;
  private startY = 0;
  private x = 0;
  private y = 0;
  private source: GameCommandOverlay | null = null;
  private projected: GameCommandOverlay | null = null;
  private readonly rectangles: GameCommandOverlay['rectangles'] = [];
  private readonly rect = { x: 0, y: 0, width: 1, height: 1 };
  private readonly band = { rect: this.rect, clip: { x: 0, y: 0, width: 0, height: 0 }, colour: 0 };

  reset(): void {
    this.down = this.observed = this.confirmed = false;
    this.source = this.projected = null;
    this.rectangles.length = 0;
  }

  begin(point: Point): void {
    this.observed = this.down = true;
    this.confirmed = false;
    this.startX = this.x = Math.floor(point.x);
    this.startY = this.y = Math.floor(point.y);
  }

  move(point: Point): boolean {
    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    if (this.x === x && this.y === y) return false;
    this.x = x;
    this.y = y;
    return this.down;
  }

  end(): boolean {
    const changed = this.down;
    this.down = false;
    this.confirmed = false;
    return changed;
  }

  present(overlay: GameCommandOverlay): GameCommandOverlay {
    if (!this.observed || overlay.overflow) return overlay;
    const band = overlay.rectangles.length === 1 ? overlay.rectangles[0] : undefined;
    if (!band) {
      if (!this.down) this.observed = false;
      return overlay;
    }
    if (this.down) {
      const r = band.rect;
      const originMatches =
        (r.x === this.startX || r.x + r.width - 1 === this.startX) &&
        (r.y === this.startY || r.y + r.height - 1 === this.startY);
      // Edge scrolling or a guest-specific gesture may move the native origin. Never replace that policy with
      // our local press point; fall back to the journal until its origin matches again.
      if (this.confirmed && !originMatches) return overlay;
      this.confirmed = originMatches;
    }
    if (this.source !== overlay) {
      this.source = overlay;
      this.projected = { ...overlay, rectangles: this.rectangles };
    }
    this.rectangles.length = 0;
    if (this.down && this.confirmed) {
      this.rect.x = Math.min(this.startX, this.x);
      this.rect.y = Math.min(this.startY, this.y);
      this.rect.width = Math.abs(this.x - this.startX) + 1;
      this.rect.height = Math.abs(this.y - this.startY) + 1;
      this.band.clip = band.clip;
      this.band.colour = band.colour;
      this.rectangles[0] = this.band;
    }
    return this.projected!;
  }
}
