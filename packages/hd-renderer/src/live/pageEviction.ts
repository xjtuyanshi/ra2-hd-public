/**
 * Eviction of HD library pages that have not been drawn for a while (mem5 round 2, for 16 GB machines). A page's HD
 * pair (colour, house paint, grey mask) is dropped from the GPU when the pages held exceed a budget and the page has
 * not been drawn for `idleSeconds`; its next use asks for it again exactly like its first use, and the view draws the
 * page's sprites from the indexed page meanwhile (LiveView.flushSprites), so an evicted page is never drawn missing or
 * black, only original for the moments its HD art takes to come back.
 */
export interface PageEvictionSettings {
  /** Seconds a page must have gone undrawn before it may be dropped. */
  idleSeconds: number;
  /** HD library pages held above this many MiB are dropped (oldest first) until the rest fits. */
  budgetMiB: number;
}

/** The 16 GB preset: pages undrawn for two minutes go once the library's HD pages hold more than 2 GiB. */
export const PAGE_EVICTION_16GB: Readonly<PageEvictionSettings> = Object.freeze({ idleSeconds: 120, budgetMiB: 2048 });

/** `hd-evict` values: 'off' (or absent) = none, '16gb' = PAGE_EVICTION_16GB, '<idle s>:<budget MiB>' or '<idle s>-<budget MiB>' (the launcher's --hd-option form) = custom. */
export function parsePageEviction(value: string | null | undefined): PageEvictionSettings | null {
  if (!value || value === 'off' || value === '0') return null;
  if (value === '16gb') return { ...PAGE_EVICTION_16GB };
  const m = /^(\d+)[:-](\d+)$/.exec(value);
  if (!m) return null;
  return { idleSeconds: Number(m[1]), budgetMiB: Number(m[2]) };
}

/**
 * Which pages to drop now: the held pages (bytes each) over budget, least recently drawn first, only those undrawn for
 * idleSeconds and not pinned (a page another layer kind still draws, or one preloaded ahead of use).
 */
export function pagesToEvict(
  held: ReadonlyMap<number, number>,
  lastDrawn: ReadonlyMap<number, number>,
  now: number,
  settings: PageEvictionSettings,
  pinned: (page: number) => boolean,
): number[] {
  let total = 0;
  for (const bytes of held.values()) total += bytes;
  const budget = settings.budgetMiB * 1048576;
  if (total <= budget) return [];
  const idleMs = settings.idleSeconds * 1000;
  const candidates = [...held.keys()]
    .filter((page) => now - (lastDrawn.get(page) ?? -Infinity) >= idleMs && !pinned(page))
    .sort((a, b) => (lastDrawn.get(a) ?? -Infinity) - (lastDrawn.get(b) ?? -Infinity));
  const out: number[] = [];
  for (const page of candidates) {
    if (total <= budget) break;
    out.push(page);
    total -= held.get(page)!;
  }
  return out;
}
