/**
 * The 16 GB look tier (mem5 round 3): opt-in only (`hd-tier=`), never on by default. Three independent switches, each a
 * look change the owner judges from side-by-side boards:
 * - `nomat`: library sprites draw without their material pages (no building material lighting: relight, occlusion,
 *   specular, glass), as they draw while a material page is still loading;
 * - `mip1`: library pages of scale 4 and above load without their level 0 (half size; sprite UVs are normalised);
 * - `halfcap`: the object-depth capture that bounds fire/effect fragments runs at half resolution.
 * `16gb` = all three. Harder (mem6, the Mac mini preset `mini` = `16gb` + both): `mip1all` also halves the 2x library
 * pages; `vehhalf` halves the vehicle projection pages (drawn about 3x minified, see VoxelProjectionState.sharpen).
 */
export interface LookTier {
  noMaterials: boolean;
  skipLevel0: boolean;
  halfCapture: boolean;
  /** `mip1all`: level 0 skipped on 2x library pages too (half size: about the original's resolution). */
  skipLevel0All?: boolean;
  /** `vehhalf`: vehicle/ship/aircraft projection pages (colour, paint, glow, shadow layers) at half size. */
  halfProjections?: boolean;
}

export function parseLookTier(value: string | null | undefined): LookTier | null {
  if (!value || value === 'off' || value === 'full') return null;
  const parts = new Set(value.split(/[,+]/));
  const mini = parts.has('mini');
  const all = mini || parts.has('16gb');
  const tier: LookTier = {
    noMaterials: all || parts.has('nomat'),
    skipLevel0: all || parts.has('mip1') || parts.has('mip1all'),
    halfCapture: all || parts.has('halfcap'),
  };
  if (mini || parts.has('mip1all')) tier.skipLevel0All = true;
  if (mini || parts.has('vehhalf')) tier.halfProjections = true;
  return tier.noMaterials || tier.skipLevel0 || tier.halfCapture || tier.halfProjections ? tier : null;
}
