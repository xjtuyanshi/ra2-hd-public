# HD texture residency and optional GPU block pages

The live library requests pages from the selected theater when an object, cell
layer or `LiveView.prepare()` needs them. The bridge forwards native sidebar
upcoming types; placed types are prepared during loading. `PageGate` bounds
in-flight decodes and `PageUploader` prioritizes visible art. This is page-level
residency: a mixed page still brings every unrelated sprite packed into it.
The current contract does not expose every opponent house's buildable list, so
sidebar preparation alone cannot guarantee a hitch-free first enemy type.

## Lossless overlay repacking

`packages/ra2-assets/python/library_repack.py` creates a **new** overlay farm,
retaining the input farm through read-only links. It groups frames by owning
type family and original page, carries the associated animations and shadows,
and recomputes explicit type page dependencies. Source-rectangle aliases share
a destination rectangle. Frame offsets, density, palettes, paint saturation,
indexed pixels and compatible material/window pixels are unchanged. Four native
pixels around each crop retain filtering neighborhoods. Moved frames keep their
source position modulo `MIP_ALIGN` (8 native pixels) and new pages are sized in
multiples of it, so the first mip levels of HD and material pages sample the same
texel blocks as the source page; very high mip levels can still differ, so exact
source crops do not replace rendered QA.

Page count is a per-frame cost: every page an on-screen object draws from is a
sprite layer with about five render objects per frame (main pass, depth capture,
mirror, ground passes). One page per type family (`--max-side 1024
--bundle-below 65536`) gave the busy perf2 frame 82 populated layers instead of 43
and about 4.5 ms more main-thread time. `--rules` (the player's own
`rulesmd.ini`) orders the families of a source page by side (`Owner=` countries'
`Side=`), kind and name before bundling, so a bundle holds types a match shows
together; with `--max-side 2048 --bundle-below 1048576` the same frame needs 51
populated layers (play9: 44) while the type library's resident pages stay about
half of the original farm's.

```bash
python3 -B packages/ra2-assets/python/library_repack.py \
  --source "$SOURCE_FARM" --out "$NEW_FARM" \
  --max-side 2048 --bundle-below 1048576 --rules "$RULES_INI" \
  --theaters desert lunar newurban snow temperate urban
```

`--compact-below F` replaces the regrouping with compaction: a page whose frames
(with their gutters) fill less than `F` of it is rewritten as one tight page with
all of its frames, when that gives one smaller page; other pages stay. Page count
and per-frame draws do not change. A compacted page never inherits the old page's
compressed variants (they hold the old size and pixels).

Pillow and NumPy must already be installed. The prepared library must hold an
inline HD-reference array aligned with its indexed pages. The destination must not exist.
An interrupted run leaves an incomplete new farm for inspection; it never
publishes changes to the input. Only completed theaters contain their repacked
`library.json` and `memory-repack.json` receipt. Receipts record transfer geometry,
source manifest SHA-256 and wall time. Do not use an incomplete farm.

## Block texture contract

`CompressedSource` in `packages/ra2-assets/src/texture.ts` advertises optional
`{ file, format }` variants. The original PNG remains mandatory. Supported
formats are `bc7`, `bc4`, `bc3`, `astc4x4` and `astc6x6`. BC3 is an explicit
quality-review prototype, never an automatic replacement for existing farms.

- An HD atlas reference may add `compressed.color` and `compressed.remap` arrays,
  and `compressed.greyMask` (see below).
- A library `normals.json` page may add a `compressed` array.
- An HD effects page may add a `compressed` array.
- A vehicle `index.json` may add `compressedTextures`, mapping relative image
  filenames to variant arrays. Variant filenames are relative to the image's
  containing directory, including for nested vehicle manifests.
- A map's `materials.json` may add `terrainMapCompressed`, mapping the terrain
  image a variant was encoded from (`terrainMap`, else the manifest's file) to a
  variant array; a variant made from another file is never used. The live view
  passes the adapter's block formats to the map load (`HdRenderer.adapterProfile`,
  the WebGPU device requests every adapter feature), the PNG is still decoded for
  the load's CPU passes (shore classification) and is not uploaded. Before the
  decoded pixels are dropped, the loader makes level 4 of the PNG's own mip chain
  on the CPU, the way the GPU mipmap pass makes it for the PNG texture
  (`ra2/terrainToneSource.ts`, a small mipmapped sRGB texture), and the cloud-tone
  map samples its means (levels ~5.3 and ~7.6) from that instead of the compressed
  copy's deep levels. ASTC error at those levels (mean 1.6–2, p99 13–15 levels on
  XMP27T8) pushed the means across the grass/sand classification and moved the
  tone by up to ±18 levels in bands along sand edges and shores; with the PNG
  chain the 64-pixel block means match the PNG build within ±1.1 levels (mem5).

House paint shading in `ra2/sprites.ts` depends on exact colour values: a painted
texel whose sampled colour is exactly grey takes its remap index from the grey,
any other one the original indexed ramp. Block coding does not keep greys exact
(a block mixing paint and coloured art is coded in RGB); measured on 215 library
pages, 37 % of painted texels, including those of the infantry ASTC pages, then
switch to the original ramp, and the two shades differ by 2–4 ramp steps there.
A per-page tolerance cannot fix it, because the test runs on the filtered colour:
at paint borders about a third of the grey texels sit next to non-grey ones. So a
compressed colour page with paint carries `compressed.greyMask`: a BC4 mask of
the PNG's non-grey texels (binary, coded exactly), sampled exactly like the colour
(alpha-weighted in the supersampled path). With it the shader reads the PNG's own
decision; without it the PNG test is unchanged. A compressed colour page whose
listed mask fails to load is replaced by its PNG. House paint itself may be a
`bc4` remap variant: `bc4.py` codes zero texels exactly and never codes a non-zero
texel as zero, so the shader's zero tests keep their result (other error bounded,
measured per page).

HD effect pages hold premultiplied colour that `live/effectSprites.ts` divides by
`max(a, 0.02)` before its fire, glow and white-hot tests; block-coding noise in
low-coverage texels changed that self-lit term on about 9 % of non-empty texels and
lit millions of empty ones. They are not compressed.

Two optional variant fields describe files that only some loaders can sample, so
other loaders skip them without a fetch: `levels: 1` (level 0 only, accepted by
the HD effect page loader, which samples level 0 alone) and `width`/`height` (the
picture padded with transparent texels at the right and bottom to the block size,
accepted by the terrain loader, which scales its composite UVs to the stored size
in the terrain and cloud-tone samplers).

The loader checks the initialized backend's actual compression features or GL
extensions. BC7/BC4 precede ASTC; BC3 is last. Unsupported variants are not fetched.
Malformed, missing or mismatched variants retain PNG loading. `PageUploader`
passes compressed textures directly to Three's backend rather than copying them
as external image strips. Indexed palette pages and frame tables remain exact.

The `HDTC` v1 container has five little-endian u32 header values: magic
`0x43544448`, version `1`, width, height and level count. Each mip has a little-
endian u32 byte length followed by native GPU blocks. All mip levels through 1x1
are required; lengths, dimensions and trailing bytes are validated. Base dimensions
must be multiples of the format's block dimensions. Rows retain PNG top-to-bottom
orientation and straight alpha. Colour-space intent stays with the original
texture consumer. Compressed bytes remain available for device recreation.

`packages/ra2-assets/python/texture_blocks.py` uses the installed Pillow BC3/BC5
encoders to prototype BC3 RGBA and BC4 red-channel pages. BC4 is the first channel
block of BC5. It generates straight-alpha mip chains, with sRGB filtering only
when `--srgb` is passed. It does not supply a BC7 or ASTC encoder.

```bash
python3 -B packages/ra2-assets/python/texture_blocks.py \
  "$COLOUR_PNG" "$NEW_BLOCK_FILE" --format bc3 --srgb
python3 -B packages/ra2-assets/python/texture_blocks.py \
  "$MASK_PNG" "$NEW_MASK_BLOCK_FILE" --format bc4
```

Vehicle paint is not generally a single-channel mask: R is coverage, G/B encode
palette-ramp position and brightness. Do not encode those pages as BC4/R8.
`singleChannelPaint: true` in a vehicle index permits R8 only when the manifest
has no house ramp (`house: null`). Single-channel emission masks also use R8.
Vehicle PNG bitmaps retain the existing context-reupload lifetime and close on
owner disposal. Mips remain for
textures that may be minified; indexed textures and frame tables already omit them.

The current block integration covers library sprites/materials, HD effects,
vehicle colour/paint/emission pages and the whole-map terrain. Vehicle shadow
arrays retain their existing path.

## ASTC farm builder and ledger

`packages/ra2-assets/tools/astcio.swift` wraps macOS ImageIO's ASTC codec (build
with `swiftc -O`; nothing is downloaded). ImageIO writes only 4x4 and 8x8 blocks
and stores block rows bottom-up, so `astc_hdtc.py` encodes every level from the
vertically flipped picture; its reader takes the first block as top-left, like
the GPU. Mip levels follow the consumer's GPU mipmap generation: `srgb` (2x2
average in linear light: library colour, terrain), `linear` (stored values:
vehicle colour, data textures) or `none` (level 0 only: HD effect pages). With
`measure`, level 0 is decoded by the same codec and compared to the source at
1:1 (visible-texel PSNR, premultiplied PSNR, luma SSIM, p99/p99.9/max error,
alpha flips at a cutout or at zero, and for material pages normal angle and
specular-class changes).

`packages/ra2-assets/python/memory_farm.py` builds a new overlay farm over any
base farm in one command: compaction per theatre, cell-art frames (ore, overlays,
smudges, trees) moved off pages that mostly hold other art, pages and vehicle
parts not a multiple of the 4x4 block padded with transparent texels on every
plane (sizes in the manifests follow; frame rects are unchanged), then ASTC 4x4
variants for library colour pages (with grey masks), vehicle colour and terrain
images, and BC4 house paint. A JSON policy enables classes and sets a per-page gate on the measured
figures; a page that fails keeps only its PNG. Encoded and padded files live in a
store named by source content hash, so rebuilding over a later base re-encodes
only changed pages. House paint is coded as
BC4 and painted colour pages get their grey mask. Material pages, indexed pages,
lit-window masks, cell art, HD effect pages and UI are not compressed: on material
pages ASTC 4x4 moved normals by up to 26 degrees (p99) and changed the specular
class of about 6 % of texels; indexed pages and window masks are exact data read
by nearest or exact tests; cell-art colour changed visibly in an earlier trial.

```bash
python3 -B packages/ra2-assets/python/memory_farm.py --base "$BASE_FARM" \
  --out "$NEW_FARM" --store "$STORE_DIR" --astcio "$ASTCIO" --policy "$POLICY_JSON" \
  --maps "$MAP_1" "$MAP_2"
python3 -B packages/ra2-assets/python/farm_gpu_ledger.py "$NEW_FARM" "$MAP_1" \
  --rules "$RULES_INI" --md ledger.md
```

`farm_gpu_ledger.py` estimates, offline, the GPU bytes each loader allocates for
one map on a device with ASTC: per plane and mip rule, compressed payloads at
their real size, vehicle projection parts and turret variants of the buildable
types, effects, terrain, UI (upper bound) and render attachments (an estimate
from earlier live allocation records, scaled by canvas pixels). Its `match3`
scene (every type three sides can build plus what the map places, pages never
evicted) is an upper bound, not a live measurement. Supporting BC7/ASTC upload does not establish encoder
quality, Windows support, whole-match memory budgets, or first-appearance latency.
Those require actual device, scene and native-resolution comparisons.

## CPU copies after upload and page eviction

Measured on a 600-unit XMP27T8 match with a compressed farm (mem5 round 2: heap sampling, an ImageBitmap tracker, a
reachability walk from the page's globals and a memory-infra dump), the web page held 2.8 GiB of ArrayBuffer backing
stores and 0.7 GiB of open ImageBitmaps, while its V8 objects were 0.23 GiB. What only fed an upload is now released
when the renderer reports the upload (`onUpdate`), like PNG library pages and indexed pages already were:

- block-compressed textures (`compressedTexture.ts`): the payload goes, the mip sizes stay; `refetchBlockPayload`
  fetches a released payload again from its variant file and marks the texture for upload (no device-loss path uses
  it yet; nothing else uploads these textures twice);
- vehicle projection PNG pages (`ra2/voxelProjection.ts`): the decoded bitmap is closed; the 8-layer shadow arrays drop
  their bytes;
- terrain CPU fields (`ra2/cache.ts releaseCpuBytes`): the shore and cliff fields after their upload, the water mask
  after its upload and the terrain build's read of it (`terrainMap.waterMaskRead`).

`hd-evict=16gb` (or `<idle s>-<budget MiB>`; `live/pageEviction.ts`, `LiveViewOptions.pageEviction`) drops the HD pair
of a library page that has not been drawn for the idle time once the library's HD pages exceed the budget (16 GB
preset: 120 s, 2048 MiB). Overlay, smudge and preloaded pages stay. The view evicts before laying out a frame's
objects and advances the library revision, so the page's sprites are drawn from its indexed page in that same frame
and its HD pair loads again like a first use; an evicted and reloaded page draws the same pixels.

## Round 3: writes in bands, shared interface bitmaps, the opt-in 16 GB look tier

- `writeTextureBands.ts`: `queue.writeTexture` calls above 8 MiB are split into bands of whole block rows (same bytes,
  same texels; verified pixel-identical on 13 scenes). It lowers the WebGPU transfer memory shared by the page and the
  GPU process by about 125 MiB in the sandbox measurement; `globalThis.__hdWholeTextureWrites = true` before the view
  starts keeps whole-level writes for A/B checks.
- `ui/sharedBitmap.ts`: one decode per interface image URL for the native page cursor and both HD interface asset sets
  (reference-counted; the last owner closes the bitmap). The cursor sheet was decoded twice (80 MiB each).
- `live/lookTier.ts`, `hd-tier=` (sandbox `&tier=`): an opt-in 16 GB look tier, **off by default and not set by any
  launcher**. `nomat` draws library sprites without their material pages, `mip1` loads library pages of scale 4 and
  above without level 0 (PNG pages decoded at half size, block pages drop their first level when the next one is still
  a whole number of blocks), `halfcap` runs the object-depth capture for fire fragments at half resolution; `16gb`
  sets all three. Each is a look change; the owner decides from side-by-side boards.
- Effect pages stay PNG: a coverage-safe ASTC bake still moves the effect shader's self-lit term (fire, glow,
  white-hot) on 1–4 % of non-empty texels and lights 0.1–0.4 M empty texels per page.

## Mac mini tier and play package

- `hd-tier=mini` adds two switches to `16gb`: `mip1all` (level 0 skipped on library pages of scale 2 and above) and
  `vehhalf` (vehicle, ship and aircraft projection pages and their shadow layers at half size,
  `ra2/voxelProjection.ts` `setHalfProjectionPages`). It is still opt-in; only the Mac mini launcher and the play
  package below pass it, together with `hd-evict=60-1024 hd-scale=0.75`.
- `scripts/remaster/macmini/pack.py` builds a folder that runs on another Apple-silicon Mac without a development
  environment: tracked code plus the runtime part of its `node_modules` (TypeScript, Vitest, Playwright, Prettier,
  tsx and `@types` left out) and built native/relay outputs, optionally an official Node.js macOS arm64 tarball given
  with `--node-tarball` (never downloaded; otherwise the target uses an installed Node 20+), the Wine app bundle, the
  player's own game folder (`--no-game` leaves it out) and the HD cache for `--theatres` and the chosen maps.
  `--dry-run --list <tsv>` writes every file with its size and prints per-part totals.
- `--hd-mode mini` (default) writes only what `hd-tier=mini` loads: library block variants from level 1 on, stored
  as `<name>.hdtc.gz` (the page server answers `<name>.hdtc` from it with `Content-Encoding: gzip`); half-size PNGs
  where level 1 is not whole 4x4 blocks or a page has no block variant; those pages carry `"stored": "half"`
  (`loadHdAtlas` then takes the files as they are). Material pages and files no runtime JSON names are left out, and
  `library.json` gets `packageRequires`: a device without those block formats keeps the original picture instead of
  drawing holes. Such a package cannot switch to the full look.
- `build_dmg.sh <target folder> <pack.py arguments>` writes the package into an APFS sparse image on the target (any
  file system, exFAT included), checksums every file, converts it to a compressed read-only `.dmg` (ULMO), removes the
  sparse image and mounts the `.dmg` read-only to check every checksum again. The target needs APFS or Mac OS Extended
  only inside the image (symlinks, permissions); the player drags the folder out of the image before running it.
- The package's `start.command` resolves every path from its own folder, sets `RA2_NATIVE_PREBUILT=1` (the native
  launcher then uses the shipped `packages/relay/dist` instead of running pnpm) and checks Chrome, Rosetta, Node, Wine
  and the game folder before starting. `selfcheck.command` writes a log of the machine, memory, displays, disk,
  Chrome, Node, Rosetta and a Wine start in a temporary prefix; it never creates the launcher's own prefix, which the
  launcher only claims when empty.
