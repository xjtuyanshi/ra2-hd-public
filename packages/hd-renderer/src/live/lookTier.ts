/**
 * The 16 GB look tier (mem5 round 3): opt-in only (`hd-tier=`), never on by default. Three independent switches, each a
 * look change the owner judges from side-by-side boards:
 * - `nomat`: library sprites draw without their material pages (no building material lighting: relight, occlusion,
 *   specular, glass), as they draw while a material page is still loading;
 * - `mip1`: library pages of scale 4 and above load without their level 0 (half size; sprite UVs are normalised);
 * - `halfcap`: the object-depth capture that bounds fire/effect fragments runs at half resolution.
 * `16gb` = all three.
 */
export interface LookTier {
  noMaterials: boolean;
  skipLevel0: boolean;
  halfCapture: boolean;
}

export function parseLookTier(value: string | null | undefined): LookTier | null {
  if (!value || value === 'off' || value === 'full') return null;
  const parts = new Set(value.split(/[,+]/));
  const all = parts.has('16gb');
  const tier = {
    noMaterials: all || parts.has('nomat'),
    skipLevel0: all || parts.has('mip1'),
    halfCapture: all || parts.has('halfcap'),
  };
  return tier.noMaterials || tier.skipLevel0 || tier.halfCapture ? tier : null;
}
