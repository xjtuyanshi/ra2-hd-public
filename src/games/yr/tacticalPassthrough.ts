import { HYPERCALL_THREAD_CURRENT } from '../../vm86/pe';
import type { GuestMemory } from '../../vm86/win32';
import {
  RENDER_PASSTHROUGH,
  RENDER_PASSTHROUGH_ALL,
  RENDER_PASSTHROUGH_KEY_RGB565,
  RENDER_PASSTHROUGH_OVERLAYS,
  RENDER_PASSTHROUGH_SUPPORTED,
  type RenderPassthroughControl,
} from '../renderPassthrough';
import {
  GATE_DATA,
  GuestGateBuilder,
  readGateCounters,
  type GateRecordSpec,
  writeGateSwitches,
  type GateMismatch,
  type GateSpec,
  type GuestGateOptions,
  type InstalledGates,
} from '../shared/guestGates';
import { le32 } from '../shared/bytes';

/**
 * YR 1.001 (gamemd.exe SHA-256 7b8a0685…94b6) native overlay passthrough; see src/games/renderPassthrough.ts for the
 * contract and docs/remaster/research/tactical-passthrough.md for the draw-pipeline map these addresses come from.
 *
 * Sources: class/vtable/function facts from the community YRpp headers (Phobos-developers/YRpp: TacticalClass,
 * DSurface/Surface virtual order, ObjectClass draw virtuals, AnimClass::IsBuildingAnim, effect arrays), everything else
 * from disassembling the player's gamemd.exe. Each site lists its original bytes; nothing is written unless all match.
 *
 * Frame order (TacticalClass::Render 0x6D3D10, called three times per frame by GScreenClass::Render 0x4F4480 with
 * mode 0 scroll, 1 terrain, 2 objects):
 *   mode 1: terrain passes redraw dirty parts of the cached terrain surface DSurface::Tile (cells, overlays, smudges and
 *           non-moving objects), then 0x6D45C7 copies Tile into the frame surface (DSurface::Composite).
 *           → TERRAIN: skip the passes and fill the frame with the key colour instead of copying.
 *   mode 2: waypoints/placement (overlay), IonBlast/Spotlight/Laser/EBolt/LineTrail/RadBeam DrawAll (effects), layer
 *           render 0x6D8DB0: per object DrawBehind + DrawIfVisible (world), then DrawExtras for every drawn techno
 *           (health bar, pips, brackets: overlay); beacons, band box, action lines, mind-control links, timers.
 *   then GScreenClass::Render draws messages and tooltips over the frame surface.
 * World objects are drawn with their logic intact (selection registration, visibility flags) under a suppression
 * depth; the SHP, voxel and voxel-shadow blitters return early while it is raised, so only their pixels disappear.
 * The EBolt, LineTrail and RadBeam lists are also where those effects age and are removed and freed, so they keep
 * running (suppressed, or with only the per-trail draw skipped); only code that keeps no simulation state is skipped.
 * Some of it still has side effects (ore glint objects and CRT rand(), the detail flag 0xABCD50, the non-critical
 * random generator 0x886B88): see Known limits in docs/remaster/research/tactical-passthrough.md.
 *
 * Switch changes are latched at the start of GScreenClass::Render (redraw:request), together with the full repaint
 * they need, so every gate sees one set of switches for a whole frame. All gates act only on the game's main thread.
 */

const YR_TACTICAL_VIEW_BOUNDS = 0x0088_6fa0; // DSurface::ViewBounds (YRpp Surface.h)
const YR_DSURFACE_VTABLE = 0x007e_85d4;

/** Category of each gate; `always` gates are the blitters, enabled whenever any category is on. */
type Category =
  | 'terrain'
  | 'objects'
  | 'effects'
  | 'dragBand'
  | 'placement'
  | 'commandLines'
  | 'rallyLines'
  | 'waypointLines'
  | 'brackets'
  | 'healthBars'
  | 'controlGroups'
  | 'primaryLabel'
  | 'veterancy'
  | 'unitPips'
  | 'mindControlLines'
  | 'buildingGhost'
  | 'planningLines'
  | 'tacticalText'
  | 'pipsScope'
  | 'always';

/** Journal record kinds (`GateRecordSpec.id`), decoded by src/games/yr/commandOverlayReader.ts. */
export const YR_JOURNAL_KIND = {
  rectEx: 1,
  shape: 2,
  line: 3,
  fillRect: 4,
  dashedLine: 5,
  line2: 6,
  depthLine: 7,
  /** Compact mark (GateMarkSpec): a battlefield shape draw. */
  mark: 8,
  /** DSurface +0x10 FillRectEx(RectangleStruct* clip, RectangleStruct* rect, colour). */
  fillRectEx: 9,
  /** DSurface +0x48 dashed line 0x7BA8C0 (Point2D* a, Point2D* b, colour, bool pattern[16], offset). */
  dashedLine0: 10,
  /** DSurface +0x58 DrawRect 0x7BAD90 (RectangleStruct* rect, colour). */
  rect: 11,
  /** BitFont::BlitString 0x434B90 (BitFont* font, DSurface* surface, wchar_t* text, x, y, maxChars, fadeLen). */
  text: 12,
  /** Continuation chunk of UTF-16 codepoints (`+4..+127`, up to 62 codepoints) following `text` or `textWrapped`. */
  textMore: 13,
  /** DSurface +0x1C FillRectTrans 0x4BB830 (RectangleStruct* rect, ColorStruct* rgb, int opacityPercent). */
  fillRectTrans: 14,
  /** BitFont::BlitWrappedString 0x434CD0 (BitFont* font, Surface* surface, wchar_t* text, x, y, w, h, ...). */
  textWrapped: 15,
} as const;
/** Journal scope ids (`GateAction` scope `id`): which caller issued a recorded primitive. 0 is a scope without id. */
export const YR_JOURNAL_SCOPE = {
  dragBand: 1,
  placementBefore: 2,
  placementAfter: 3,
  actionLine: 4,
  foreignActionLine: 5,
  rallyBefore: 6,
  rallyAfter: 7,
  waypointBefore: 8,
  waypointAfter: 9,
  bracketRear: 10,
  healthBar: 11,
  unitPips: 12,
  veterancy: 13,
  primaryLabel: 14,
  mindControlLine: 15,
  planningBefore: 16,
  planningNodes: 17,
  planningHover: 18,
  buildingGhost: 19,
  timer: 20,
  message: 21,
  tacticalBanner: 22,
  beaconText: 23,
} as const;
/** PLACE.SHP pointer global: CellClass 0x47EC90 and 0x6D5030 pass [0x8A03FC] to CC_Draw_Shape (0x47EF52, 0x47EF9D). */
export const YR_PLACE_SHAPE_GLOBAL = 0x008a_03fc;
/**
 * Shape pointer globals of the battlefield marks:
 * - [0xAC147C] PIPS.SHP (loaded at 0x5F770A): health ticks, building pips, ammo pips and veterancy chevrons
 * - [0xAC1478] PIPBRD.SHP (loaded at 0x5F76BC): mobile health-bar border
 * - [0xAC1480] PIPS2.SHP (loaded at 0x5F7758): passenger, garrison and special pips
 * - [0xABF294] MOUSE.SHA (used at 0x63D78E): Hold-Z waypoint midpoint action badges
 * - [0xB0E644] MOUSE.SHA (loaded at 0x6DAE0C): Tactical::DrawWaypoints marker shapes
 * The order is the mark record's `slot` (YR_MARK_SHAPES in commandOverlayReader.ts).
 */
export const YR_PIPS_SHAPE_GLOBAL = 0x00ac_147c;
export const YR_PIP_BORDER_SHAPE_GLOBAL = 0x00ac_1478;
export const YR_PIPS2_SHAPE_GLOBAL = 0x00ac_1480;
export const YR_CURSOR_SHAPE_GLOBAL = 0x00ab_f294;
export const YR_WAYPOINT_CURSOR_GLOBAL = 0x00b0_e644;
/** Bytes reserved for compact marks at the end of the journal block: 2048 marks of 32 bytes. */
export const YR_JOURNAL_MARK_BYTES = 0x10000;
const CONTROL_GROUP_SCOPE_SWITCH = [{ scope: YR_JOURNAL_SCOPE.unitPips, switch: 'overlay:control-groups' }] as const;
const DRAW_SHAPE_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.shape,
  args: 14,
  // CC_Draw_Shape stack arguments: shape, frame, Point2D* position, RectangleStruct* bounds, flags, ...
  deref: [
    { arg: 2, dwords: 2, slot: 0 },
    { arg: 3, dwords: 4, slot: 1 },
  ],
  shapeFilter: { arg: 0, address: YR_PLACE_SHAPE_GLOBAL, orScopes: [YR_JOURNAL_SCOPE.buildingGhost] },
  // Health bars keep `this` in esi (0x6F64A6) and the Point2D* screen anchor in edi (0x6F6630, 0x6F6852, 0x6F68E8).
  // DrawPips (unitPips) and DrawVeterancy (veterancy) record `this` and their Point2D* anchor via scope `context`.
  // Waypoint and Hold-Z planning badges record MOUSE.SHA frames in world/screen space without an object owner.
  marks: {
    id: YR_JOURNAL_KIND.mark,
    scopes: [
      { scope: YR_JOURNAL_SCOPE.healthBar, source: 'registers' },
      { scope: YR_JOURNAL_SCOPE.unitPips, source: 'context', switch: 'overlay:unit-pips:marks' },
      { scope: YR_JOURNAL_SCOPE.veterancy, source: 'context' },
      { scope: YR_JOURNAL_SCOPE.waypointBefore, source: 'context', switch: 'overlay:waypoint-marks' },
      { scope: YR_JOURNAL_SCOPE.waypointAfter, source: 'context', switch: 'overlay:waypoint-marks' },
      { scope: YR_JOURNAL_SCOPE.planningBefore, source: 'context' },
      { scope: YR_JOURNAL_SCOPE.planningNodes, source: 'context' },
      { scope: YR_JOURNAL_SCOPE.planningHover, source: 'context' },
    ],
    arg: 0,
    globals: [
      YR_PIPS_SHAPE_GLOBAL,
      YR_PIP_BORDER_SHAPE_GLOBAL,
      YR_PIPS2_SHAPE_GLOBAL,
      YR_CURSOR_SHAPE_GLOBAL,
      YR_WAYPOINT_CURSOR_GLOBAL,
    ],
    frameArg: 1,
    pointArg: 2,
    flagsArg: 4,
  },
};
const RECT_EX_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.rectEx,
  args: 3,
  // DrawRectEx(RectangleStruct* clip, RectangleStruct* rectangle, colour) at DSurface vtable +0x54 (0x7BADC0).
  deref: [
    { arg: 0, dwords: 4, slot: 0 },
    { arg: 1, dwords: 4, slot: 1 },
  ],
};
const RECT_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.rect,
  args: 2,
  // DrawRect(RectangleStruct* rectangle, colour) at DSurface vtable +0x58 (0x7BAD90).
  deref: [{ arg: 0, dwords: 4, slot: 0 }],
  scopeSwitches: CONTROL_GROUP_SCOPE_SWITCH,
};
const FILL_RECT_EX_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.fillRectEx,
  args: 3,
  // FillRectEx(RectangleStruct* clip, RectangleStruct* rectangle, colour) at DSurface vtable +0x10 (0x4BB620).
  deref: [
    { arg: 0, dwords: 4, slot: 0 },
    { arg: 1, dwords: 4, slot: 1 },
  ],
};
const FILL_RECT_TRANS_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.fillRectTrans,
  args: 3,
  // FillRectTrans(RectangleStruct* rectangle, ColorStruct* rgb, int opacity) at DSurface vtable +0x1C (0x4BB830).
  deref: [
    { arg: 0, dwords: 4, slot: 0 },
    { arg: 1, dwords: 1, slot: 1 },
  ],
};
const TEXT_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.text,
  args: 7,
  // BitFont::BlitString 0x434B90 (BitFont* font, DSurface* surface, wchar_t* text, x, y, maxChars, fadeLen).
  // Copies up to 14 UTF-16 codepoints at +40..+67 (plus up to 3 continuation records of 62 codepoints for long lines),
  // font colour/spacing (+0x24..+0x2F) in slot 0, font clip bounds (+0x30..+0x3F) in slot 1, and flags (+0x40..+0x43) in slot 2.
  wideString: {
    arg: 2,
    maxChars: 14,
    offset: 40,
    continuationId: YR_JOURNAL_KIND.textMore,
    maxContinuations: 3,
  },
  deref: [
    { arg: 0, offset: 0x24, dwords: 3, slot: 0 },
    { arg: 0, offset: 0x30, dwords: 4, slot: 1 },
    { arg: 0, offset: 0x40, dwords: 1, slot: 2 },
  ],
  scopeSwitches: [
    ...CONTROL_GROUP_SCOPE_SWITCH,
    { scope: YR_JOURNAL_SCOPE.waypointBefore, switch: 'overlay:waypoint-marks' },
    { scope: YR_JOURNAL_SCOPE.waypointAfter, switch: 'overlay:waypoint-marks' },
  ],
};
const TEXT_WRAPPED_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.textWrapped,
  args: 9,
  // BitFont::BlitWrappedString 0x434CD0 (BitFont* font, Surface* surface, wchar_t* text, x, y, w, h, ?, alignFlags, ?).
  wideString: {
    arg: 2,
    maxChars: 10,
    offset: 48,
    continuationId: YR_JOURNAL_KIND.textMore,
    maxContinuations: 3,
  },
  deref: [
    { arg: 0, offset: 0x24, dwords: 3, slot: 0 },
    { arg: 0, offset: 0x30, dwords: 4, slot: 1 },
    { arg: 0, offset: 0x40, dwords: 1, slot: 2 },
  ],
};
/**
 * Line primitives of the DSurface vtable, recorded inside the command-overlay scopes. Point and rectangle arguments
 * are pointers to caller temporaries, so they are copied. Signatures read from each implementation:
 * - +0x30 DrawLine 0x7BA5E0 (Point2D* a, Point2D* b, colour), a one-pixel line.
 * - +0x14 FillRect 0x4BB5F0 (RectangleStruct* r, colour).
 * - +0x48 dashed line 0x7BA8C0 (Point2D* a, Point2D* b, colour, bool pattern[16], offset): 5-argument variant used by
 *   planning mode (0x63D8E3).
 * - +0x4C dashed line 0x4C0750 (Point2D* a, Point2D* b, colour, bool pattern[16], offset, zTest): after ordering the
 *   ends by x it plots pixel i along the major axis only where pattern[(offset + i * step) & 15] is set (0x4C085B..).
 * - +0x50 line 0x4C0E30 (Point2D* a, Point2D* b, colour, zTest).
 * - +0x34 depth-tested line 0x4BFD30 (RectangleStruct* clip, Point2D* a, Point2D* b, colour, zA, zB, ?), used by
 *   TacticalClass vtable +0x60 (0x6DBB60: world line between two CoordStructs, the selection box of buildings).
 */
const points = (first: number) =>
  [
    { arg: first, dwords: 2, slot: 0 },
    { arg: first + 1, dwords: 2, slot: 1 },
  ] as const;
const LINE_RECORD: GateRecordSpec = { id: YR_JOURNAL_KIND.line, args: 3, deref: points(0) };
const FILL_RECT_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.fillRect,
  args: 2,
  deref: [{ arg: 0, dwords: 4, slot: 0 }],
  scopeSwitches: CONTROL_GROUP_SCOPE_SWITCH,
};
const DASHED_LINE_0_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.dashedLine0,
  args: 5,
  deref: [...points(0), { arg: 3, dwords: 4, slot: 2 }],
};
const DASHED_LINE_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.dashedLine,
  args: 6,
  deref: [...points(0), { arg: 3, dwords: 4, slot: 2 }],
};
const LINE2_RECORD: GateRecordSpec = { id: YR_JOURNAL_KIND.line2, args: 4, deref: points(0) };
const DEPTH_LINE_RECORD: GateRecordSpec = {
  id: YR_JOURNAL_KIND.depthLine,
  args: 7,
  deref: [...points(1), { arg: 0, dwords: 4, slot: 2 }],
};
/** Guest memory of the argument journal: a 64-byte header, 2047 records of 128 bytes, then the compact mark area. */
export const YR_JOURNAL_BYTES = 0x40000 + YR_JOURNAL_MARK_BYTES;

interface YrGate extends GateSpec {
  readonly category: Category;
}

/** vtable slots of ObjectClass draw virtuals (YRpp order, offsets confirmed by the layer render at 0x6D8DB0). */
const DRAW_IF_VISIBLE = 0x104;
const DRAW_BEHIND = 0x10c;

const suppressSlot = (
  name: string,
  category: Category,
  vtable: number,
  slot: number,
  target: number,
  alternate?: GateSpec['alternate'],
): YrGate => ({
  name,
  category,
  site: { kind: 'pointer', address: vtable + slot, target },
  action: { kind: 'suppress' },
  ...(alternate ? { alternate } : {}),
});

const skipCall = (name: string, category: Category, address: number, target: number): YrGate => ({
  name,
  category,
  site: { kind: 'call', address, target },
  action: { kind: 'skip', returnBytes: 0 },
});

const suppressCall = (name: string, category: Category, address: number, target: number): YrGate => ({
  name,
  category,
  site: { kind: 'call', address, target },
  action: { kind: 'suppress' },
});

/** Runs the original with the journal scope raised: only recorded primitives react (see GateAction 'scope'). */
const scopeCall = (name: string, category: Category, address: number, target: number, id?: number): YrGate => ({
  name,
  category,
  site: { kind: 'call', address, target },
  action: { kind: 'scope', ...(id === undefined ? {} : { id }) },
});

/** AnimClass::IsBuildingAnim (YRpp AnimClass.h; also tested by the layer render at 0x6D91D8). */
const ANIM_IS_BUILDING_ANIM = 0x118;

const skipTerrainPass = (index: number, address: number, target: number, returnBytes: number): YrGate => ({
  name: `terrain:pass${index}`,
  category: 'terrain',
  site: { kind: 'call', address, target },
  action: { kind: 'skip', returnBytes },
});

export const YR_PASSTHROUGH_GATES: readonly YrGate[] = [
  // Terrain passes of TacticalClass::Render mode 1: redraw the dirty parts of DSurface::Tile (cells, overlays, smudges,
  // cached buildings and trees). While terrain passthrough is on the frame never shows that cache, so they are skipped;
  // the dirty list is still consumed by Render itself, and switching off forces a full repaint (redraw:request).
  skipTerrainPass(1, 0x006d_4471, 0x006d_2b60, 0x10),
  skipTerrainPass(2, 0x006d_448b, 0x006d_3660, 0x10),
  skipTerrainPass(3, 0x006d_449d, 0x006d_2de0, 0x0c),
  skipTerrainPass(4, 0x006d_44af, 0x006d_3470, 0x0c),
  skipTerrainPass(5, 0x006d_44c1, 0x006d_3290, 0x0c),
  skipTerrainPass(6, 0x006d_44d3, 0x006d_3ac0, 0x0c),
  skipTerrainPass(7, 0x006d_44e5, 0x006d_3040, 0x0c),
  skipTerrainPass(8, 0x006d_44f7, 0x006d_3870, 0x0c),
  // 0x6D7840, called last in mode 2 (0x6D492B, thiscall with two rectangles, ret 8): ore/gem glints, written straight
  // into the locked frame surface (0x6D7BB4 `mov [edx+esi*2], ax`), so no blitter gate sees them. Not draw-only: it
  // keeps per-cell glint objects (CellClass+0xFC) and calls the CRT rand(), which no simulation code is known to use.
  {
    name: 'terrain:ore-glints',
    category: 'terrain',
    site: { kind: 'call', address: 0x006d_492b, target: 0x006d_7840 },
    action: { kind: 'skip', returnBytes: 0x08 },
  },
  // World objects: DrawIfVisible (draws the body via DrawIt) and DrawBehind, per class vtable.
  suppressSlot('unit:draw', 'objects', 0x007f_5c70, DRAW_IF_VISIBLE, 0x0073_b0b0),
  suppressSlot('unit:behind', 'objects', 0x007f_5c70, DRAW_BEHIND, 0x006f_60d0),
  suppressSlot('infantry:draw', 'objects', 0x007e_b058, DRAW_IF_VISIBLE, 0x005f_4b10),
  suppressSlot('infantry:behind', 'objects', 0x007e_b058, DRAW_BEHIND, 0x006f_60d0),
  suppressSlot('building:draw', 'objects', 0x007e_3ebc, DRAW_IF_VISIBLE, 0x0043_cea0),
  // Pinned 0x6F60D0 draws only selected-building rear brackets (type 6 and +0x83 at 0x6F60D8..0x6F60EC),
  // not world art. Keep the building +0x10C slot untouched so its line primitives stay native overlays.
  suppressSlot('aircraft:draw', 'objects', 0x007e_22a4, DRAW_IF_VISIBLE, 0x005f_4b10),
  suppressSlot('aircraft:behind', 'objects', 0x007e_22a4, DRAW_BEHIND, 0x006f_60d0),
  suppressSlot('terrain-object:draw', 'objects', 0x007f_522c, DRAW_IF_VISIBLE, 0x0071_cc50),
  suppressSlot('veinhole:draw', 'objects', 0x007f_66a8, DRAW_IF_VISIBLE, 0x005f_4b10),
  // Effects in the layers. Building animations (IsBuildingAnim) belong to their building: objects category.
  suppressSlot('anim:draw', 'effects', 0x007e_3354, DRAW_IF_VISIBLE, 0x0042_2c70, {
    thisByteOffset: ANIM_IS_BUILDING_ANIM,
    switch: 'anim:building',
  }),
  suppressSlot('particle:draw', 'effects', 0x007e_f954, DRAW_IF_VISIBLE, 0x005f_4b10),
  suppressSlot('particle-system:draw', 'effects', 0x007e_fb9c, DRAW_IF_VISIBLE, 0x005f_4b10),
  suppressSlot('bullet:draw', 'effects', 0x007e_46e4, DRAW_IF_VISIBLE, 0x005f_4b10),
  suppressSlot('voxel-anim:draw', 'effects', 0x007f_6318, DRAW_IF_VISIBLE, 0x0074_9b20),
  suppressSlot('wave:draw', 'effects', 0x007f_6bf4, DRAW_IF_VISIBLE, 0x005f_4b10),
  suppressSlot('building-light:draw', 'effects', 0x007e_3ad0, DRAW_IF_VISIBLE, 0x005f_4b10),
  // Effect lists drawn directly by TacticalClass::Render (mode 2), each `call rel32` with no arguments. Ion blasts
  // (per blast 0x53D580), spotlights (0x5FF850) and lasers (0x550260) keep no game state and write pixels straight
  // into the locked surface where no blitter gate sees them, so their whole lists are skipped.
  skipCall('ion-blast:draw-all', 'effects', 0x006d_4656, 0x0053_d850),
  skipCall('spotlight:draw-all', 'effects', 0x006d_4664, 0x005f_ffa0),
  skipCall('laser:draw-all', 'effects', 0x006d_4669, 0x0055_0240),
  // EBolt::DrawAll 0x4C2830 is the only code that ages bolts (`sar` Lifetime, 0x4C2940) and removes and frees them
  // (0x4C2951..0x4C29BA). It must run: suppressed, its per-bolt draw 0x4C1F20 reaches the frame only through DSurface
  // vtable +0x34 (gated blitter), so only the pixels disappear.
  suppressCall('ebolt:draw-all', 'effects', 0x006d_466e, 0x004c_2830),
  // LineTrail DrawAll 0x556D40 is the only caller of LineTrail::Update 0x556B70 and the only runtime remover/deleter
  // (0x556D7C..0x556DC6). Its per-trail draw 0x556C00 (thiscall, plain `ret`, only projects points and draws) writes
  // through a direct call to 0x4BEAC0 that no blitter gate covers, so that one call is skipped instead.
  skipCall('line-trail:draw', 'effects', 0x0055_6dd2, 0x0055_6c00),
  // RadBeam DrawAll 0x6591B0 is the only caller of 0x659650/0x659CA0, whose return values decide deletion, and the only
  // remover/freer (0x659383..0x6593CD); both draw through DSurface +0x34 (gated), so the list runs suppressed.
  suppressCall('rad-beam:draw-all', 'effects', 0x006d_4678, 0x0065_91b0),
  // Command overlays (TacticalClass::Render mode 2, 0x6D46BD / 0x6D4651 / 0x6D46D8): the original draws them straight
  // into the frame; inside a journal scope their primitives are recorded instead of drawn (blit:rect-ex, blit:shape).
  scopeCall('overlay:drag-band', 'dragBand', 0x006d_46bd, 0x006d_a180, YR_JOURNAL_SCOPE.dragBand),
  scopeCall('overlay:placement:0', 'placement', 0x006d_4651, 0x006d_5030, YR_JOURNAL_SCOPE.placementBefore),
  scopeCall('overlay:placement:1', 'placement', 0x006d_46d8, 0x006d_5030, YR_JOURNAL_SCOPE.placementAfter),
  // Action lines. TacticalClass::Render calls vtable +0x438 of every selected techno of the player (0x6D4750, while
  // the option byte 0x843108 is set); the mobile implementation 0x4DC060 (the building one, 0x459E60, is empty) ends
  // in 0x7049C0 (source CoordStruct, target CoordStruct, ColorStruct, dashed, outlined; ret 0x24), which projects both
  // ends and draws the 3x3 end squares (FillRect), the optional black outline and the solid or dashed line. Scoped
  // at its entry with `ecx` (`this`, verified at both callers 0x4DC19B and 0x4DC323) so mobile origins follow HD units.
  {
    name: 'overlay:action-line',
    category: 'commandLines',
    site: { kind: 'entry', address: 0x0070_49c0, prologue: [0x81, 0xec, 0x80, 0x00, 0x00, 0x00] },
    action: { kind: 'scope', id: YR_JOURNAL_SCOPE.actionLine, context: { owner: 'ecx' } },
  },
  // 0x4DC340: the same lines for selected objects the player does not control (0x6D478E, ecx = selected techno).
  {
    name: 'overlay:action-line:foreign',
    category: 'commandLines',
    site: { kind: 'call', address: 0x006d_478e, target: 0x004d_c340 },
    action: { kind: 'scope', id: YR_JOURNAL_SCOPE.foreignActionLine, context: { owner: 'ecx' } },
  },
  // Mind-control link lines. CaptureManagerClass::DrawLinks 0x472160 (called at 0x6D4724) calls 0x704E40 for every
  // active link with `ecx` = controller TechnoClass* (0x472282): two 3x3 end squares (FillRectEx) and 32 segments of
  // the pulsing sine/parabola arc (DSurface +0x50).
  {
    name: 'overlay:mind-control-line',
    category: 'mindControlLines',
    site: { kind: 'entry', address: 0x0070_4e40, prologue: [0x81, 0xec, 0x90, 0x00, 0x00, 0x00] },
    action: { kind: 'scope', id: YR_JOURNAL_SCOPE.mindControlLine, context: { owner: 'ecx' } },
  },
  // 0x6DA9D0 (rally point lines of selected buildings) and 0x6DAD60 (waypoint paths), each called before and after
  // the world, plus planning / persistent command paths (Hold-Z, Guard, Area-Guard, Attack-Move) drawn by 0x63B0A0
  // (0x6D46EA), 0x63B150 (0x6D46EF) and 0x63B2F0 (0x6D491A).
  scopeCall('overlay:rally:0', 'rallyLines', 0x006d_4648, 0x006d_a9d0, YR_JOURNAL_SCOPE.rallyBefore),
  scopeCall('overlay:rally:1', 'rallyLines', 0x006d_46cf, 0x006d_a9d0, YR_JOURNAL_SCOPE.rallyAfter),
  scopeCall('overlay:waypoint:0', 'waypointLines', 0x006d_463f, 0x006d_ad60, YR_JOURNAL_SCOPE.waypointBefore),
  scopeCall('overlay:waypoint:1', 'waypointLines', 0x006d_46c6, 0x006d_ad60, YR_JOURNAL_SCOPE.waypointAfter),
  scopeCall('overlay:planning:0', 'planningLines', 0x006d_46ea, 0x0063_b0a0, YR_JOURNAL_SCOPE.planningBefore),
  scopeCall('overlay:planning:1', 'planningLines', 0x006d_46ef, 0x0063_b150, YR_JOURNAL_SCOPE.planningNodes),
  scopeCall('overlay:planning:hover', 'planningLines', 0x006d_491a, 0x0063_b2f0, YR_JOURNAL_SCOPE.planningHover),
  // Selection box of buildings: every edge is TacticalClass vtable +0x60 (0x7F4348 + 0x60 -> 0x6DBB60, world line
  // through the depth-tested DSurface +0x34). The rear half is drawn by the building's DrawBehind slot (0x6F60D0,
  // before the building body), the front half by TechnoClass::DrawExtras 0x6F5190 after the world; the rear scope
  // carries an id so the host can put those lines behind its own building.
  {
    name: 'overlay:bracket:rear',
    category: 'brackets',
    site: { kind: 'pointer', address: 0x007e_3ebc + DRAW_BEHIND, target: 0x006f_60d0 },
    action: { kind: 'scope', id: YR_JOURNAL_SCOPE.bracketRear },
  },
  {
    name: 'overlay:world-line',
    category: 'brackets',
    site: { kind: 'pointer', address: 0x007f_4348 + 0x60, target: 0x006d_bb60 },
    action: { kind: 'scope' },
  },
  // Health bars. TechnoClass::DrawHealthBar 0x6F64A0 (vtable +0x44C of every techno class, no direct caller; thiscall,
  // ret 0xC) draws, for a building, one PIPS.SHP pip per step along the box edge (frame 1 / 2 / 4 by health state for
  // the filled ones, frame 0 for the rest) and, for a mobile object, the PIPBRD.SHP frame (only while selected) and
  // PIPS.SHP ticks (frame 16 / 17 / 18 by the Rules thresholds at +0x1700 / +0x1708). The counts, frames and positions
  // are the engine's; inside the scope those shape draws become compact marks. Its tail call to DrawPips 0x709A90
  // (vtable +0x450 at 0x6F682C / 0x6F6AB0, arg 1 = Point2D* object center at [esp+0x7c], arg 0 = Point2D* pip corner)
  // enters `unitPips` when unitPips or controlGroups is enabled, or unscopes when both are off so healthBars alone
  // never captures pips or group boxes.
  {
    name: 'overlay:health-bar',
    category: 'healthBars',
    site: { kind: 'entry', address: 0x006f_64a0, prologue: [0x83, 0xec, 0x3c, 0x53, 0x55] },
    action: { kind: 'scope', id: YR_JOURNAL_SCOPE.healthBar },
  },
  {
    name: 'overlay:pips',
    category: 'pipsScope',
    site: { kind: 'entry', address: 0x0070_9a90, prologue: [0x83, 0xec, 0x64, 0x53, 0x55] },
    action: {
      kind: 'scope',
      id: YR_JOURNAL_SCOPE.unitPips,
      context: { owner: 'ecx', anchorArg: 1 },
      elseUnscope: true,
    },
  },
  // Veterancy chevrons: TechnoClass::DrawVeterancy 0x70A990 (thiscall, Point2D* anchor at arg 0, RectangleStruct*
  // bounds at arg 1, ret 0x8), called from DrawExtras, draws PIPS.SHP frame 14 / 15 / 19 with flags 0xE00.
  {
    name: 'overlay:veterancy',
    category: 'veterancy',
    site: { kind: 'entry', address: 0x0070_a990, prologue: [0x83, 0xec, 0x08, 0x53, 0x55] },
    action: {
      kind: 'scope',
      id: YR_JOURNAL_SCOPE.veterancy,
      context: { owner: 'ecx', anchorArg: 0 },
      elseUnscope: true,
    },
  },
  // Primary-factory label: TechnoClass::DrawPrimaryFactory 0x70AA60 (thiscall, arg 1 = Point2D* anchor at [esp+0x148],
  // ret 0xC), draws the background FillRect (+0x14), house-coloured DrawRect (+0x58) and BitFont string (`主要` /
  // `Primary` from CSF `TXT_PRIMARY`).
  {
    name: 'overlay:primary-label',
    category: 'primaryLabel',
    site: { kind: 'entry', address: 0x0070_aa60, prologue: [0x81, 0xec, 0x30, 0x01, 0x00, 0x00] },
    action: {
      kind: 'scope',
      id: YR_JOURNAL_SCOPE.primaryLabel,
      context: { owner: 'ecx', anchorArg: 1 },
      elseUnscope: true,
    },
  },
  // Building placement ghost: BuildingClass::DrawPlacement 0x43D030 (vtable +0x118, called at 0x6D53C5 inside
  // TacticalClass::DrawPlacement 0x6D5030), draws PendingObject's body SHP in two clipped translucent halves.
  {
    name: 'overlay:building-ghost',
    category: 'buildingGhost',
    site: { kind: 'entry', address: 0x0043_d030, prologue: [0x83, 0xec, 0x28, 0x55, 0x56] },
    action: {
      kind: 'scope',
      id: YR_JOURNAL_SCOPE.buildingGhost,
      context: { owner: 'ecx' },
      elseUnscope: true,
    },
  },
  // Tactical bitmap-font HUD text:
  // - 0x6D4B50 DrawTimers (mission timer 0x6D49AA, superweapon timers 0x6D4A6B, blackout timers 0x6D4B08; updates 0s flash state)
  // - 0x6D4E20 TacticalClass::DrawBanner (0x6D4B2B centered campaign/trigger text; SHP banners pass through unfiltered)
  // - 0x5D49A0 MessageListClass::Draw (0x4F455D EVA subtitles, chat, system lines and active chat input/cursor; updates teleprinter)
  // - 0x55F1E0 tactical FPS / network stats overlay (0x4F457E when [0xA8B8B4] != 0)
  // - 0x430250 BeaconClass::Draw (0x430B64 inside BeaconManagerClass::Draw; PBEACON.SHP passes through unfiltered)
  {
    name: 'overlay:timer',
    category: 'tacticalText',
    site: { kind: 'entry', address: 0x006d_4b50, prologue: [0x81, 0xec, 0x34, 0x06, 0x00, 0x00] },
    action: { kind: 'scope', id: YR_JOURNAL_SCOPE.timer },
  },
  scopeCall('overlay:banner', 'tacticalText', 0x006d_4b2b, 0x006d_4e20, YR_JOURNAL_SCOPE.tacticalBanner),
  scopeCall('overlay:messages', 'tacticalText', 0x004f_455d, 0x005d_49a0, YR_JOURNAL_SCOPE.message),
  scopeCall('overlay:net-stats', 'tacticalText', 0x004f_457e, 0x0055_f1e0, YR_JOURNAL_SCOPE.tacticalBanner),
  scopeCall('overlay:beacon', 'tacticalText', 0x0043_0b64, 0x0043_0250, YR_JOURNAL_SCOPE.beaconText),
  // Blitters: return early only while called from inside a suppressed draw.
  {
    name: 'blit:shape',
    category: 'always',
    // CC_Draw_Shape (YRpp Surface.h), __fastcall with 14 stack arguments (ret 0x38).
    site: { kind: 'entry', address: 0x004a_ed70, prologue: [0x81, 0xec, 0x94, 0x00, 0x00, 0x00] },
    action: { kind: 'blit', returnBytes: 0x38, record: DRAW_SHAPE_RECORD },
  },
  {
    name: 'blit:bitfont',
    category: 'always',
    // BitFont::BlitString 0x434B90 (BitFont* font, DSurface* surface, wchar_t* text, x, y, maxChars, fadeLen; ret 0x1c).
    site: { kind: 'entry', address: 0x0043_4b90, prologue: [0x56, 0x8b, 0x74, 0x24, 0x08, 0x57] },
    action: { kind: 'blit', returnBytes: 0x1c, record: TEXT_RECORD },
  },
  {
    name: 'blit:bitfont-wrapped',
    category: 'always',
    // BitFont::BlitWrappedString 0x434CD0 (BitFont* font, Surface* surface, wchar_t* text, x, y, w, h, ...; ret 0x28).
    site: { kind: 'entry', address: 0x0043_4cd0, prologue: [0x83, 0xec, 0x30, 0x53, 0x55, 0x56] },
    action: { kind: 'blit', returnBytes: 0x28, record: TEXT_WRAPPED_RECORD },
  },
  {
    name: 'blit:cc-voxel',
    category: 'always',
    // CC_Draw_Voxel 0x4AF2A0 (YRpp Surface.h: called directly by VoxelAnimClass::Draw_It 0x749D6E/0x749EE4 for debris
    // shadows/bodies and BulletClass::Draw_Voxel 0x46B2E9 for BlimpBombP/ChemMissile/Torpedo), __fastcall ret 0x2c.
    site: { kind: 'entry', address: 0x004a_f2a0, prologue: [0x8b, 0x44, 0x24, 0x18, 0x83, 0xec, 0x20] },
    action: { kind: 'blit', returnBytes: 0x2c },
  },
  {
    name: 'blit:voxel',
    category: 'always',
    // TechnoClass::DrawVoxel (called by FootClass::Draw_A_VXL 0x4DAF10 and building voxel turrets), ret 0x28.
    site: { kind: 'entry', address: 0x0070_6640, prologue: [0x83, 0xec, 0x40, 0x53, 0x55] },
    action: { kind: 'blit', returnBytes: 0x28 },
  },
  {
    name: 'blit:voxel-shadow',
    category: 'always',
    // TechnoClass::DrawVoxelShadow (YRpp TechnoClass.h 0x706BD0), ret 0x2c.
    site: { kind: 'entry', address: 0x0070_6bd0, prologue: [0x83, 0xec, 0x3c, 0x53, 0x55] },
    action: { kind: 'blit', returnBytes: 0x2c },
  },
  // Surface primitives world code calls directly (spark particles use SetPixel, some effects draw lines): the DSurface
  // vtable 0x7E85D4 (read from the live surfaces), slot order from YRpp Surface.h, argument bytes from each
  // implementation's own `ret`. Only suppressed callers are affected; they report success (eax = 1).
  ...(
    [
      [0x08, 0x004b_b080, 0x14, 'copy-part'],
      [0x0c, 0x004b_b0d0, 0x1c, 'copy'],
      [0x10, 0x004b_b620, 0x0c, 'fill-rect-ex', FILL_RECT_EX_RECORD],
      [0x14, 0x004b_b5f0, 0x08, 'fill-rect', FILL_RECT_RECORD],
      [0x18, 0x007b_bab0, 0x04, 'fill'],
      [0x1c, 0x004b_b830, 0x0c, 'fill-rect-trans', FILL_RECT_TRANS_RECORD],
      [0x20, 0x007b_b350, 0x24, 'ellipse'],
      [0x24, 0x007b_aeb0, 0x08, 'set-pixel'],
      [0x2c, 0x007b_a610, 0x10, 'line-ex'],
      [0x30, 0x007b_a5e0, 0x0c, 'line', LINE_RECORD],
      [0x34, 0x004b_fd30, 0x1c, 'line-colour', DEPTH_LINE_RECORD],
      [0x38, 0x004b_bca0, 0x1c, 'line-multiply'],
      [0x3c, 0x004b_c750, 0x2c, 'line-subtract'],
      [0x40, 0x004b_df00, 0x1c, 'line-rgb-multiply'],
      [0x44, 0x007b_ab90, 0x10, 'plot-line'],
      [0x48, 0x007b_a8c0, 0x14, 'dashed-line', DASHED_LINE_0_RECORD],
      [0x4c, 0x004c_0750, 0x18, 'dashed-line2', DASHED_LINE_RECORD],
      [0x50, 0x004c_0e30, 0x10, 'line2', LINE2_RECORD],
      [0x54, 0x007b_adc0, 0x0c, 'rect-ex', RECT_EX_RECORD],
      [0x58, 0x007b_ad90, 0x08, 'rect', RECT_RECORD],
      [0x88, 0x007b_af90, 0x0c, 'put-pixel-clip'],
      [0x90, 0x004b_f750, 0x1c, 'gradient-line'],
    ] as readonly (readonly [number, number, number, string, GateRecordSpec?])[]
  ).map(([slot, target, returnBytes, name, record]): YrGate => ({
    name: `blit:surface-${name}`,
    category: 'always',
    site: { kind: 'pointer', address: YR_DSURFACE_VTABLE + slot, target },
    action: { kind: 'blit', returnBytes, returnValue: 1, ...(record ? { record } : {}) },
  })),
];

/**
 * TacticalClass::Render mode 1, 0x6D45C7..0x6D45DA: `push 1; push 0; mov edx,[ecx]; push ViewBounds; push eax;
 * push ViewBounds; call [edx+8]` = Composite->CopyFromPart(&ViewBounds, Tile, &ViewBounds, 0, 1) (Surface vtable
 * order from YRpp). Replaced by `call stub; jmp 0x6D45DB` where the stub either repeats that copy or, while the
 * terrain switch is on, calls FillRect(&ViewBounds, key) (vtable +0x14; DSurface vtable 0x7E85D4 → 0x4BB5F0, which
 * forwards to FillRectEx 0x4BB620 with the whole surface as clip) on the same surface.
 */
const TERRAIN_COPY_SITE = 0x006d_45c7;
const TERRAIN_COPY_ORIGINAL = [
  0x6a,
  0x01,
  0x6a,
  0x00,
  0x8b,
  0x11,
  0x68,
  ...le32(YR_TACTICAL_VIEW_BOUNDS),
  0x50,
  0x68,
  ...le32(YR_TACTICAL_VIEW_BOUNDS),
  0xff,
  0x52,
  0x08,
] as const;
const TERRAIN_COPY_RESUME = 0x006d_45db;

/**
 * GScreenClass::Render 0x4F44A5..0x4F44AE: `mov eax,[esi+0xc]; mov dword [esi+0xc],0` reads and clears the "redraw"
 * request that becomes TacticalClass::Render's full-redraw argument. Replaced by `call stub` + 5 NOPs. When the host
 * changed the categories, the stub copies the pending switches into the live ones and calls the game's own
 * GScreenClass::MarkNeedsRedraw(1) (0x4F42F0, thiscall, ret 4: sets TacticalClass::Redrawing and the request), then
 * performs the original read and clear. The code after the site (0x4F44AF: `test eax,eax; setne cl; ...`) needs only
 * eax, so the stub may clobber ecx, edx and the flags.
 *
 * Why here: YR also caches non-moving objects (buildings, trees) in the terrain surface DSurface::Tile, redrawing only
 * dirty parts, and the terrain passes, the terrain fill and every object gate of one frame must agree. The host can
 * run between any two guest instructions (for example during the DirectDraw Unlock at 0x6D455E, just before the
 * terrain copy), so switches it writes directly could change halfway through a frame: turning terrain off after the
 * passes were skipped would copy the stale Tile into the frame. Latched here, a change takes effect exactly at the
 * start of a frame that also repaints everything, as after a large scroll.
 */
const REDRAW_SITE = 0x004f_44a5;
const REDRAW_ORIGINAL = [0x8b, 0x46, 0x0c, 0xc7, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x00] as const;
const MARK_NEEDS_REDRAW = 0x004f_42f0;

/**
 * User words of the gate data page: `flags` the categories last requested by the host, `applied` the categories the
 * guest latched at its last frame boundary.
 */
const WORD = { flags: 0, key: 1, fills: 2, redrawRequest: 3, redraws: 4, applied: 5 } as const;

/**
 * Gates act only on the game's main thread, which runs all tactical drawing: the VM runs the PE entry point as guest
 * thread 0 (src/vm86/shim/state.ts) and keeps the running thread's id at HYPERCALL_THREAD_CURRENT. YR's WWMouse thread
 * (CreateThread proc 0x7B8610 → 0x7BA090) restores and saves the software cursor background through
 * DSurface::Primary->CopyFromPart (vtable +0x08, 0x7B90AB) and may preempt the main thread inside a suppressed draw.
 */
const YR_GATE_THREAD = { currentAddress: HYPERCALL_THREAD_CURRENT, owner: 0 } as const;

const DATA_BYTES = GATE_DATA.size;
const CODE_BYTES = 0x3000;
const JOURNAL_CODE_BYTES = 0x8000;

const OVERLAY_CATEGORIES: ReadonlySet<Category> = new Set([
  'dragBand',
  'placement',
  'commandLines',
  'rallyLines',
  'waypointLines',
  'brackets',
  'healthBars',
  'controlGroups',
  'primaryLabel',
  'veterancy',
  'unitPips',
  'mindControlLines',
  'buildingGhost',
  'planningLines',
  'tacticalText',
  'pipsScope',
]);

function withoutRecord(gate: YrGate): YrGate {
  if (gate.action.kind !== 'blit' || !gate.action.record) return gate;
  const { record: _record, ...action } = gate.action;
  return { ...gate, action };
}

export interface YrPassthroughInstall {
  readonly control: RenderPassthroughControl;
  readonly gates: InstalledGates;
}

export type YrPassthroughResult =
  ({ ok: true } & YrPassthroughInstall) | { ok: false; reason: string; mismatches: readonly GateMismatch[] };

/**
 * Build and install every gate into memory handed out by `reserve` (zero-filled, aligned as requested): a 4 KiB data
 * page and a separate code page, so guest writes to the data page never touch a page holding compiled code.
 * All-or-nothing: on any original-byte mismatch nothing is written.
 */
export function installYrTacticalPassthrough(
  memory: GuestMemory,
  reserve: (size: number, alignment?: number) => number,
  thread: GuestGateOptions['thread'] = YR_GATE_THREAD,
  options: { readonly journal?: boolean } = {},
): YrPassthroughResult {
  const codeBytes = options.journal ? JOURNAL_CODE_BYTES : CODE_BYTES;
  const data = reserve(DATA_BYTES, DATA_BYTES);
  const code = reserve(codeBytes, DATA_BYTES);
  // The argument journal (command overlays) costs 36 KiB of patch memory and needs a host reader: only hosts that ask.
  const journal = options.journal
    ? { address: reserve(YR_JOURNAL_BYTES, 0x1000), size: YR_JOURNAL_BYTES, markBytes: YR_JOURNAL_MARK_BYTES }
    : undefined;
  const builder = new GuestGateBuilder(memory, data, code, code + codeBytes, {
    thread,
    ...(journal ? { journal } : {}),
  });
  // Custom terrain site first, so its stub sits at the start of the code page.
  const fill = builder.asm.here;
  emitTerrainFill(builder);
  builder.patch('terrain:fill', TERRAIN_COPY_SITE, TERRAIN_COPY_ORIGINAL, [
    0xe8,
    ...le32(fill - (TERRAIN_COPY_SITE + 5)),
    0xeb,
    TERRAIN_COPY_RESUME - (TERRAIN_COPY_SITE + 7),
    ...new Array(TERRAIN_COPY_ORIGINAL.length - 7).fill(0x90),
  ]);
  const redraw = builder.asm.here;
  emitRedrawRequest(builder);
  builder.patch('redraw:request', REDRAW_SITE, REDRAW_ORIGINAL, [
    0xe8,
    ...le32(redraw - (REDRAW_SITE + 5)),
    ...new Array(REDRAW_ORIGINAL.length - 5).fill(0x90),
  ]);
  for (const gate of YR_PASSTHROUGH_GATES) {
    if (journal) builder.addGate(gate);
    else if (!OVERLAY_CATEGORIES.has(gate.category)) builder.addGate(withoutRecord(gate));
  }
  const result = builder.install();
  if (!result.ok) return result;
  const gates = result.gates;
  memory.write_memory(new Uint8Array(le32(RENDER_PASSTHROUGH_KEY_RGB565)), builder.userWord(WORD.key));
  return { ok: true, gates, control: createControl(gates, builder.userWord(0), journal) };
}

function emitTerrainFill(builder: GuestGateBuilder): void {
  const { asm } = builder;
  builder.emitOwnerThreadCheck('terrain:fill:original');
  const terrain = builder.switchWord('terrain:fill');
  asm.btMem(terrain.address, terrain.bit).jc('terrain:fill:key');
  asm.label('terrain:fill:original');
  // Original copy: Composite->CopyFromPart(&ViewBounds, Tile(eax), &ViewBounds, 0, 1).
  asm.pushImm(1).pushImm(0).pushImm(YR_TACTICAL_VIEW_BOUNDS).raw(0x50).pushImm(YR_TACTICAL_VIEW_BOUNDS);
  asm.raw(0x8b, 0x11, 0xff, 0x52, 0x08).ret(); // mov edx,[ecx]; call [edx+8]
  asm.label('terrain:fill:key');
  asm.incMem(builder.userWord(WORD.fills));
  asm.pushMem(builder.userWord(WORD.key)).pushImm(YR_TACTICAL_VIEW_BOUNDS);
  asm.raw(0x8b, 0x11, 0xff, 0x52, 0x14).ret(); // mov edx,[ecx]; call [edx+0x14] FillRect(&ViewBounds, colour)
}

function emitRedrawRequest(builder: GuestGateBuilder): void {
  const { asm } = builder;
  builder.emitOwnerThreadCheck('redraw:read');
  builder.emitJournalFlip();
  const request = builder.userWord(WORD.redrawRequest);
  asm.cmpMemImm8(request, 0).je('redraw:read');
  asm.movMemImm(request, 0).incMem(builder.userWord(WORD.redraws));
  builder.emitLatchSwitches();
  asm.movEaxMem(builder.userWord(WORD.flags)).movMemEax(builder.userWord(WORD.applied));
  asm.pushImm(1).raw(0x8b, 0xce).call(MARK_NEEDS_REDRAW); // push 1; mov ecx, esi; call MarkNeedsRedraw
  asm.label('redraw:read');
  asm.raw(0x8b, 0x46, 0x0c, 0xc7, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x00).ret(); // original read and clear
}

/** Switches enabled by a set of category flags. */
export function yrPassthroughSwitches(flags: number): string[] {
  const on = (category: Category) =>
    category === 'always'
      ? (flags & RENDER_PASSTHROUGH_SUPPORTED) !== 0
      : category === 'pipsScope'
        ? (flags & (RENDER_PASSTHROUGH.unitPips | RENDER_PASSTHROUGH.controlGroups)) !== 0
        : (flags & RENDER_PASSTHROUGH[category]) !== 0;
  const switches = YR_PASSTHROUGH_GATES.filter((gate) => on(gate.category)).map((gate) => gate.name);
  if (flags & RENDER_PASSTHROUGH_OVERLAYS) switches.push('overlay:record');
  if (flags & RENDER_PASSTHROUGH.unitPips) switches.push('overlay:unit-pips:marks');
  if (flags & RENDER_PASSTHROUGH.controlGroups) switches.push('overlay:control-groups');
  if (flags & RENDER_PASSTHROUGH.planningLines) switches.push('overlay:waypoint-marks');
  if (flags & RENDER_PASSTHROUGH.terrain) switches.push('terrain:fill');
  if (flags & RENDER_PASSTHROUGH.objects) switches.push('anim:building');
  return switches;
}

function readUserWords(memory: GuestMemory, userBase: number): number[] {
  const bytes = memory.read_memory(userBase, 32);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: 8 }, (_, index) => view.getUint32(index * 4, true));
}

function createControl(
  gates: InstalledGates,
  userBase: number,
  journal: { address: number; size: number } | undefined,
): RenderPassthroughControl {
  const supported = journal ? RENDER_PASSTHROUGH_SUPPORTED : RENDER_PASSTHROUGH_ALL;
  return {
    supported,
    ...(journal ? { journal } : {}),
    keyRgb565: RENDER_PASSTHROUGH_KEY_RGB565,
    configAddress: gates.data,
    set(memory, flags) {
      if (!Number.isInteger(flags) || flags < 0 || flags & ~supported) return false;
      const previous = readUserWords(memory, userBase)[WORD.flags];
      // Pending only: the redraw:request stub latches them at the next frame start, with a full repaint. The host runs
      // only between guest instructions, so the bitmap is complete before the request is visible; should the guest be
      // halfway through copying an older bitmap, the new request makes the next frame latch again.
      writeGateSwitches(memory, gates, yrPassthroughSwitches(flags), 'pending');
      memory.write_memory(new Uint8Array(le32(flags)), userBase + WORD.flags * 4);
      if (flags !== previous) memory.write_memory(new Uint8Array(le32(1)), userBase + WORD.redrawRequest * 4);
      return true;
    },
    repaint(memory) {
      // The redraw:request stub latches the (unchanged) switches and calls GScreenClass::MarkNeedsRedraw(1) at the
      // next frame start, which redraws the whole terrain cache DSurface::Tile.
      memory.write_memory(new Uint8Array(le32(1)), userBase + WORD.redrawRequest * 4);
      return true;
    },
    read(memory) {
      const words = readUserWords(memory, userBase);
      return {
        flags: words[WORD.flags]!,
        applied: words[WORD.applied]!,
        counters: {
          ...readGateCounters(memory, gates),
          'terrain:fill': words[WORD.fills]!,
          'redraw:request': words[WORD.redraws]!,
        },
      };
    },
  };
}

/** GameRuntimeHooks entry: install, or report why not and leave the image untouched. */
export function prepareYrRenderPassthrough(
  memory: GuestMemory,
  reserve: (size: number, alignment?: number) => number,
  thread: GuestGateOptions['thread'] = YR_GATE_THREAD,
): RenderPassthroughControl | null {
  let result: YrPassthroughResult;
  try {
    result = installYrTacticalPassthrough(memory, reserve, thread);
  } catch (error) {
    // No room or unreadable memory: run the game unpatched rather than fail the session.
    console.warn('[passthrough] YR tactical passthrough not installed:', error);
    return null;
  }
  if (result.ok) return result.control;
  console.warn(
    `[passthrough] YR tactical passthrough not installed: ${result.reason}`,
    result.mismatches.map((m) => ({
      site: m.name,
      address: `0x${m.address.toString(16)}`,
      expected: m.expected.map((b) => b.toString(16).padStart(2, '0')).join(' '),
      actual: m.actual.map((b) => b.toString(16).padStart(2, '0')).join(' '),
    })),
  );
  return null;
}

/** Every site the installer verifies, with its original bytes (documentation, tests and image checks). */
export function yrPassthroughOriginalBytes(
  options: { readonly journal?: boolean } = {},
): { name: string; address: number; bytes: number[] }[] {
  const sites = YR_PASSTHROUGH_GATES.filter((gate) => options.journal || !OVERLAY_CATEGORIES.has(gate.category)).map(
    ({ name, site }) => ({
      name,
      address: site.address,
      bytes:
        site.kind === 'pointer'
          ? le32(site.target)
          : site.kind === 'call'
            ? [0xe8, ...le32(site.target - (site.address + 5))]
            : [...site.prologue],
    }),
  );
  return [
    { name: 'terrain:fill', address: TERRAIN_COPY_SITE, bytes: [...TERRAIN_COPY_ORIGINAL] },
    { name: 'redraw:request', address: REDRAW_SITE, bytes: [...REDRAW_ORIGINAL] },
    ...sites,
  ];
}
