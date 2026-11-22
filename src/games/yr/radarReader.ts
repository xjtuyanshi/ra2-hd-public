import {
  GAME_RENDER_SHROUD,
  type GameRenderRadar,
  type GameRenderRadarBlip,
  type GameRenderRadarEvent,
  type GameRenderRadarScoreRow,
  type GameRenderRadarTerrain,
  type GameRenderRect,
  type GameRenderShroud,
} from '../renderState';
import type { GuestMemoryAccessor } from '../shared/memoryAccessor';
import { YR_FOUNDATION_SIZES } from './objectCoords';
import { YR_SIDEBAR } from './sidebarReader';
import { YR_STARTUP_PAGE_HASH } from './startupPage';
import {
  isPlausiblePointer,
  readAsciiZ,
  readPointerVector,
  readUtf16Z,
  YR_STATE_GLOBALS,
  YR_STATE_LIMITS,
  YR_STATE_OFFSETS,
  YR_STATE_VTABLES,
} from './stateReader';
import { readYrUnitDisguise } from './unitDisguise';

/**
 * Pinned YR 1.001 RadarClass (`0x87F7E8`) and RadarEventClass (`0xB04DA8`) layout.
 * Instruction evidence:
 * - State machine & mode switch: `0x6531DB..0x6534EA`, `0x656BE0..0x656DB8`, `0x6578F0..0x657C90`.
 * - 24-bit RGB terrain cache `[S+0x123C]` (`width` `+0x1240`, `height` `+0x1244`, dirty cells `+0x1234`):
 *   `0x654C96..0x65503B` and `0x655250..0x655528`.
 * - Shroud/fog & techno blips (`OnRadar` byte `+0x423`, `RadarInvisible` `+0x22F`, `Insignificant` `+0x232`,
 *   house colour `+0x56F9..+0x56FB`, flash inversion `+0x174/+0x17C` vs `Rules+0x88`): `0x655C50..0x65608F`.
 * - Scoreboard (`TXT_PLAYER`, `TXT_KILLS`, `House+0x1602A`, kills `+0x53E4`/`+0x5438`): `0x653FA0..0x654318`.
 * - Radar events/pings (`0xB04DA8`, `0x40` bytes each, `Matrix3D::Rotate_Z` `0x5AF1A0`): `0x660000..0x6607C2`.
 */
export const YR_RADAR = Object.freeze({
  singleton: YR_SIDEBAR.singleton,
  aperture: 0x11f0,
  dirtyCellCount: 0x1234,
  terrainBuffer: 0x123c,
  terrainWidth: 0x1240,
  terrainHeight: 0x1244,
  zoomFactor: 0x1488,
  baseX: 0x1490,
  baseY: 0x1498,
  mapRect: 0x149c,
  stage: 0x14ac,
  activation: 0x14b0,
  viewRect: 0x14dc,
  animFrame: 0x14fc,
  outlineColor: 0xb0fa1c,
  shroudEnabled: 0xb73550,
  sessionMode: 0xa8b238,
  rules: 0x8871e0,
  radarEvents: 0xb04da8,
  radarEventBytes: 0x40,
  radarEventLimit: 64,
  maxTerrainDim: 1024,
});

const S = YR_RADAR.singleton;
const MAX_SCREEN = 16384;
const F32_VIEW = new DataView(new ArrayBuffer(4));

function f32(m: GuestMemoryAccessor, at: number): number {
  F32_VIEW.setUint32(0, m.u32(at), true);
  return F32_VIEW.getFloat32(0, true);
}

const EVENT_COLOR_INDEX = [0, 1, 1, 0, 0, 2, 3, 3, 3, 3, 3, 1, 1] as const;
const EVENT_COLORS: ReadonlyArray<{ bright: [number, number, number]; dark: [number, number, number] }> = [
  { bright: [255, 0, 255], dark: [128, 0, 128] },
  { bright: [255, 255, 0], dark: [128, 128, 0] },
  { bright: [0, 255, 255], dark: [0, 128, 128] },
];

export interface ReadYrRadarOptions {
  shroud?: GameRenderShroud | null;
  /** Re-sample `[S+0x123C]` even when buffer metadata and shroud reference have not changed. */
  refreshTerrain?: boolean;
}

function rect(m: GuestMemoryAccessor, at: number): GameRenderRect | null {
  if (!isPlausiblePointer(m, at, 16)) return null;
  const x = m.i32(at),
    y = m.i32(at + 4),
    width = m.i32(at + 8),
    height = m.i32(at + 12);
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > MAX_SCREEN || y + height > MAX_SCREEN) return null;
  return { x, y, width, height };
}

function csfLabel(m: GuestMemoryAccessor, wanted: string): string | null {
  wanted = wanted.toLowerCase();
  const labels = m.u32(YR_SIDEBAR.labels),
    values = m.u32(YR_SIDEBAR.values);
  const count = m.i32(YR_SIDEBAR.labelCount),
    valueCount = m.i32(YR_SIDEBAR.valueCount);
  if (
    count <= 0 ||
    count > 65536 ||
    valueCount <= 0 ||
    valueCount > 65536 ||
    !isPlausiblePointer(m, labels, count * 0x28) ||
    !isPlausiblePointer(m, values, valueCount * 4)
  )
    return null;
  let lo = 0,
    hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1,
      entry = labels + mid * 0x28;
    const name = readAsciiZ(m, entry, 0x20)?.toLowerCase();
    if (!name) return null;
    if (name < wanted) lo = mid + 1;
    else if (name > wanted) hi = mid - 1;
    else {
      const index = m.i32(entry + 0x24),
        n = m.i32(entry + 0x20);
      if (n <= 0 || index < 0 || index + n > valueCount) return null;
      const strPtr = m.u32(values + index * 4);
      if (!strPtr || strPtr < 0x10000 || strPtr & 1 || strPtr + 512 > m.size) return null;
      return readUtf16Z(m, strPtr, 256);
    }
  }
  return null;
}

/** `0x50B6F0`: whether `owner` bypasses local shroud on the radar (`PlayerControl`/`IsPlayer` in campaign, exact local in MP). */
function bypassesRadarShroud(m: GuestMemoryAccessor, owner: number, localHouse: number): boolean {
  if (!owner || !isPlausiblePointer(m, owner, 0x200)) return false;
  if (m.i32(YR_RADAR.sessionMode) === 0) {
    return m.u8(owner + 0x1ec) !== 0 || m.u8(owner + 0x1ed) !== 0;
  }
  return owner === localHouse;
}

/** `0x4F9A90`: whether `localHouse` considers `targetHouse` an ally. */
function isAlliedWith(m: GuestMemoryAccessor, localHouse: number, targetHouse: number): boolean {
  if (!localHouse || !targetHouse) return false;
  if (localHouse === targetHouse) return true;
  if (!isPlausiblePointer(m, localHouse, 0x578c) || !isPlausiblePointer(m, targetHouse, 0x38)) return false;
  const idx = m.i32(targetHouse + YR_STATE_OFFSETS.houseArrayIndex);
  if (idx < 0 || idx >= 32) return false;
  return ((m.u32(localHouse + 0x5788) >>> idx) & 1) !== 0;
}

function houseRadarColor(m: GuestMemoryAccessor, house: number): [number, number, number] {
  if (house && isPlausiblePointer(m, house, 0x56fc)) {
    return [m.u8(house + 0x56f9), m.u8(house + 0x56fa), m.u8(house + 0x56fb)];
  }
  return [160, 160, 160];
}

function readTechnoType(m: GuestMemoryAccessor, ptr: number, vtable: number): number {
  if (vtable === YR_STATE_VTABLES.building) return isPlausiblePointer(m, ptr, 0x524) ? m.u32(ptr + 0x520) : 0;
  if (vtable === YR_STATE_VTABLES.infantry) return isPlausiblePointer(m, ptr, 0x6c4) ? m.u32(ptr + 0x6c0) : 0;
  if (vtable === YR_STATE_VTABLES.unit || vtable === YR_STATE_VTABLES.aircraft)
    return isPlausiblePointer(m, ptr, 0x6c8) ? m.u32(ptr + 0x6c4) : 0;
  return 0;
}

function readBlips(
  m: GuestMemoryAccessor,
  localHouse: number,
  frame: number,
  shroudEnabled: boolean,
  shroud: GameRenderShroud | null,
  mapRect: GameRenderRect,
  baseX: number,
  baseY: number,
  zoomFactor: number,
): GameRenderRadarBlip[] {
  const technos = readPointerVector(m, YR_STATE_GLOBALS.technos, 4 * YR_STATE_LIMITS.objectsPerKind);
  if (!technos || !(zoomFactor > 0) || !Number.isFinite(zoomFactor)) return [];
  const rules = m.u32(YR_RADAR.rules);
  const flashDivisor = isPlausiblePointer(m, rules, 0x8c) ? Math.max(1, m.i32(rules + 0x88)) : 1;

  const projectCell = (u: number, v: number) => ({
    x: mapRect.x + (baseX + u - v) * zoomFactor,
    y: mapRect.y + (u + v - baseY) * zoomFactor,
  });
  const isCellRevealed = (cx: number, cy: number): boolean => {
    if (!shroudEnabled) return true;
    if (!shroud) return false;
    const sx = cx - shroud.originX,
      sy = cy - shroud.originY;
    if (sx < 0 || sy < 0 || sx >= shroud.width || sy >= shroud.height) return false;
    const state = shroud.cells[sy * shroud.width + sx]!;
    return state !== GAME_RENDER_SHROUD.shrouded && state !== GAME_RENDER_SHROUD.none;
  };

  const others: GameRenderRadarBlip[] = [];
  const locals: GameRenderRadarBlip[] = [];

  for (const ptr of technos) {
    if (!isPlausiblePointer(m, ptr, 0x520)) continue;
    if (m.u8(ptr + 0x423) === 0 || m.u8(ptr + 0x81) !== 0) continue;
    const vtable = m.u32(ptr);
    if (
      vtable !== YR_STATE_VTABLES.building &&
      vtable !== YR_STATE_VTABLES.unit &&
      vtable !== YR_STATE_VTABLES.infantry &&
      vtable !== YR_STATE_VTABLES.aircraft
    )
      continue;
    const type = readTechnoType(m, ptr, vtable);
    if (!isPlausiblePointer(m, type, 0xca0)) continue;
    const owner = m.u32(ptr + 0x21c);

    // 0x655DFF..0x655E17: RadarInvisible hides non-allied technos.
    if (m.u8(type + 0x22f) !== 0 && !isAlliedWith(m, localHouse, owner)) continue;
    // 0x655E24..0x655E60: Insignificant (without RadarVisible override) skips MultiplayPassive/neutral owners.
    if (m.u8(type + 0x232) !== 0 && m.u8(type + 0xc9b) === 0) {
      if (!owner || !isPlausiblePointer(m, owner, 0x38)) continue;
      const houseType = m.u32(owner + 0x34);
      if (!isPlausiblePointer(m, houseType, 0x1a8) || m.u8(houseType + 0x1a6) !== 0) continue;
    }

    // 0x655F50..0x655FD4: effective house colour (disguise house when disguised to the local viewer).
    let colorHouse = owner;
    if (m.u8(ptr + 0x1d8) !== 0 && isPlausiblePointer(m, ptr, 0x520)) {
      const disguiseHouse = m.u32(ptr + 0x51c);
      if (disguiseHouse && !isAlliedWith(m, localHouse, owner)) {
        if (vtable !== YR_STATE_VTABLES.unit || readYrUnitDisguise(m, ptr, frame)?.active !== false) {
          colorHouse = disguiseHouse;
        }
      }
    }
    let color = houseRadarColor(m, colorHouse);

    // 0x655FEB..0x656045: local-player under-attack radar flash inverts colour on odd flash intervals.
    if (owner === localHouse) {
      const start = m.i32(ptr + 0x174),
        rem = m.i32(ptr + 0x17c);
      const left = start === -1 ? rem : rem - (frame - start);
      if (left > 0 && Math.trunc((left - 1) / flashDivisor) % 2 === 1) {
        color = [255 - color[0], 255 - color[1], 255 - color[2]];
      }
    }

    const isLocal = owner === localHouse;
    const out = isLocal ? locals : others;
    const wx = m.i32(ptr + 0x9c),
      wy = m.i32(ptr + 0xa0);
    const bypassShroud = bypassesRadarShroud(m, owner, localHouse);

    if (vtable === YR_STATE_VTABLES.building) {
      if (!isPlausiblePointer(m, type, 0xef4)) continue;
      const fIdx = m.i32(type + 0xef0);
      const size = YR_FOUNDATION_SIZES[fIdx];
      const fw = size && size[0] > 0 ? size[0] : 1;
      const fh = size && size[1] > 0 ? size[1] : 1;
      const cx0 = wx >> 8,
        cy0 = wy >> 8;
      let visibleCount = 0;
      if (bypassShroud || !shroudEnabled) {
        visibleCount = fw * fh;
      } else {
        for (let dy = 0; dy < fh; dy++) {
          for (let dx = 0; dx < fw; dx++) {
            if (isCellRevealed(cx0 + dx, cy0 + dy)) visibleCount++;
          }
        }
      }
      if (visibleCount === 0) continue;
      if (visibleCount === fw * fh) {
        const p0 = projectCell(cx0, cy0);
        const p1 = projectCell(cx0 + fw, cy0);
        const p2 = projectCell(cx0 + fw, cy0 + fh);
        const p3 = projectCell(cx0, cy0 + fh);
        const center = projectCell(cx0 + fw * 0.5, cy0 + fh * 0.5);
        out.push({
          kind: 'building',
          color,
          ...(isLocal ? { local: true } : {}),
          points: [p0, p1, p2, p3],
          x: center.x,
          y: center.y,
        });
      } else {
        for (let dy = 0; dy < fh; dy++) {
          for (let dx = 0; dx < fw; dx++) {
            const cx = cx0 + dx,
              cy = cy0 + dy;
            if (!isCellRevealed(cx, cy)) continue;
            const center = projectCell(cx + 0.5, cy + 0.5);
            out.push({
              kind: 'building',
              color,
              ...(isLocal ? { local: true } : {}),
              points: [
                projectCell(cx, cy),
                projectCell(cx + 1, cy),
                projectCell(cx + 1, cy + 1),
                projectCell(cx, cy + 1),
              ],
              x: center.x,
              y: center.y,
            });
          }
        }
      }
    } else {
      const cx = wx >> 8,
        cy = wy >> 8;
      if (!bypassShroud && !isCellRevealed(cx, cy)) continue;
      const u = wx / 256,
        v = wy / 256;
      const pt = projectCell(u, v);
      if (
        pt.x < mapRect.x - 1 ||
        pt.y < mapRect.y - 1 ||
        pt.x > mapRect.x + mapRect.width + 1 ||
        pt.y > mapRect.y + mapRect.height + 1
      )
        continue;
      out.push({
        kind: 'unit',
        color,
        ...(isLocal ? { local: true } : {}),
        x: Math.max(mapRect.x, Math.min(mapRect.x + mapRect.width - 0.001, pt.x)),
        y: Math.max(mapRect.y, Math.min(mapRect.y + mapRect.height - 0.001, pt.y)),
      });
    }
  }
  return [...others, ...locals];
}

function readEvents(m: GuestMemoryAccessor, radarRect: GameRenderRect, frame: number): GameRenderRadarEvent[] {
  const pointers = readPointerVector(m, YR_RADAR.radarEvents, YR_RADAR.radarEventLimit);
  if (!pointers) return [];
  const events: GameRenderRadarEvent[] = [];
  for (const ptr of pointers) {
    if (!isPlausiblePointer(m, ptr, YR_RADAR.radarEventBytes)) continue;
    const visible = m.u8(ptr + 0x3c) !== 0;
    const start = m.i32(ptr + 0x30),
      rem = m.i32(ptr + 0x38);
    const left = start === -1 ? rem : rem - (frame - start);
    if (!visible && left <= 0) continue;
    const type = m.i32(ptr);
    if (type < 0 || type >= EVENT_COLOR_INDEX.length) continue;
    const colorIdx = EVENT_COLOR_INDEX[type]!;
    if (colorIdx >= EVENT_COLORS.length) continue;
    const radius = f32(m, ptr + 0x0c),
      angle = f32(m, ptr + 0x10),
      progress = f32(m, ptr + 0x18);
    if (!Number.isFinite(radius) || !(radius > 0) || !Number.isFinite(angle) || !Number.isFinite(progress)) continue;
    const cx = radarRect.x + m.i32(ptr + 0x04),
      cy = radarRect.y + m.i32(ptr + 0x08);
    // 0x5AF1A0 Matrix3D::Rotate_Z maps (r, 0, 0) -> (r * cos(a), -r * sin(a)).
    const vx = radius * Math.cos(angle),
      vy = -radius * Math.sin(angle);
    const palette = EVENT_COLORS[colorIdx]!;
    events.push({
      corners: [
        { x: cx + vx, y: cy + vy },
        { x: cx - vy, y: cy + vx },
        { x: cx - vx, y: cy - vy },
        { x: cx + vy, y: cy - vx },
      ],
      brightColor: palette.bright,
      darkColor: palette.dark,
      progress: Math.max(0, Math.min(1, progress)),
    });
  }
  return events;
}

function readScoreboard(m: GuestMemoryAccessor): NonNullable<GameRenderRadar['scoreboard']> | null {
  const houses = readPointerVector(m, YR_STATE_GLOBALS.houses, YR_STATE_LIMITS.houses);
  if (!houses) return null;
  const playerHeader = csfLabel(m, 'TXT_PLAYER') ?? 'Player';
  const killsHeader = csfLabel(m, 'TXT_KILLS') ?? 'Kills';
  const fallbackComputer = csfLabel(m, 'TXT_COMPUTER') ?? 'Computer';
  const rows: GameRenderRadarScoreRow[] = [];
  for (const house of houses) {
    if (!isPlausiblePointer(m, house, 0x5700) || house + 0x16060 > m.size) continue;
    const houseType = m.u32(house + YR_STATE_OFFSETS.houseType);
    if (!isPlausiblePointer(m, houseType, 0x1a8) || m.u8(houseType + 0x1a5) === 0) continue;
    const defeated = m.u8(house + YR_STATE_OFFSETS.houseDefeated) !== 0;
    const rawName = readUtf16Z(m, house + YR_STATE_OFFSETS.houseUIName, 21) ?? '';
    const baseName = rawName.length > 0 ? rawName : fallbackComputer;
    const name = baseName.length > 18 ? `${baseName.slice(0, 18)}.` : baseName;
    let kills = 0;
    for (let i = 0; i < 20; i++) {
      kills += m.i32(house + 0x53e4 + i * 4) + m.i32(house + 0x5438 + i * 4);
    }
    rows.push({
      name,
      kills: Math.max(0, kills),
      color: defeated ? [160, 160, 160] : houseRadarColor(m, house),
      defeated,
    });
  }
  return { playerHeader, killsHeader, rows };
}

/** Stateful read-only YR radar observer. Reuses terrain RGBA publications across frames when unchanged. */
export function createYrRadarReader(
  memory: () => GuestMemoryAccessor,
  hash: string,
): ((options?: ReadYrRadarOptions) => GameRenderRadar | null) | null {
  if (hash !== YR_STARTUP_PAGE_HASH) return null;
  let cachedTerrain: GameRenderRadarTerrain | null = null;
  let terrainKey = '';
  let lastShroudRef: GameRenderShroud | null | undefined = undefined;

  const sampleTerrain = (
    m: GuestMemoryAccessor,
    baseX: number,
    baseY: number,
    shroudEnabled: boolean,
    shroud: GameRenderShroud | null,
    forceRefresh: boolean,
  ): GameRenderRadarTerrain | null => {
    if (shroudEnabled && !shroud) return null;
    const bufPtr = m.u32(S + YR_RADAR.terrainBuffer);
    const width = m.i32(S + YR_RADAR.terrainWidth);
    const height = m.i32(S + YR_RADAR.terrainHeight);
    const dirtyCount = m.i32(S + YR_RADAR.dirtyCellCount);
    if (
      width <= 0 ||
      width > YR_RADAR.maxTerrainDim ||
      height <= 0 ||
      height > YR_RADAR.maxTerrainDim ||
      !isPlausiblePointer(m, bufPtr, width * height * 3)
    ) {
      cachedTerrain = null;
      terrainKey = '';
      lastShroudRef = undefined;
      return null;
    }
    const nextKey = `${bufPtr}:${width}:${height}:${baseX}:${baseY}:${Number(shroudEnabled)}:${dirtyCount}`;
    const effectiveShroud = shroudEnabled ? shroud : null;
    if (!forceRefresh && cachedTerrain && terrainKey === nextKey && lastShroudRef === effectiveShroud) {
      return cachedTerrain;
    }
    const rgb = m.bytes(bufPtr, width * height * 3);
    if (rgb.byteLength !== width * height * 3) return null;
    const rgba = new Uint8Array(width * height * 4);
    const sOriginX = shroud?.originX ?? 0,
      sOriginY = shroud?.originY ?? 0,
      sWidth = shroud?.width ?? 0,
      sHeight = shroud?.height ?? 0,
      sCells = shroud?.cells;

    let src = 0,
      dst = 0;
    for (let by = 0; by < height; by++) {
      const sum = by + baseY;
      for (let bx = 0; bx < width; bx++, src += 3, dst += 4) {
        if (!shroudEnabled) {
          rgba[dst] = rgb[src]!;
          rgba[dst + 1] = rgb[src + 1]!;
          rgba[dst + 2] = rgb[src + 2]!;
          rgba[dst + 3] = 255;
          continue;
        }
        const diff = bx - baseX;
        const u = diff - ((diff + sum) & 1);
        const cx = ((u + sum) >> 1) - sOriginX;
        const cy = ((sum - u) >> 1) - sOriginY;
        const state =
          cx >= 0 && cy >= 0 && cx < sWidth && cy < sHeight ? sCells![cy * sWidth + cx]! : GAME_RENDER_SHROUD.shrouded;
        if (state === GAME_RENDER_SHROUD.visible) {
          rgba[dst] = rgb[src]!;
          rgba[dst + 1] = rgb[src + 1]!;
          rgba[dst + 2] = rgb[src + 2]!;
        } else if (state === GAME_RENDER_SHROUD.fogged) {
          rgba[dst] = rgb[src]! >>> 1;
          rgba[dst + 1] = rgb[src + 1]! >>> 1;
          rgba[dst + 2] = rgb[src + 2]! >>> 1;
        }
        rgba[dst + 3] = 255;
      }
    }
    terrainKey = nextKey;
    lastShroudRef = effectiveShroud;
    if (
      cachedTerrain &&
      cachedTerrain.width === width &&
      cachedTerrain.height === height &&
      cachedTerrain.rgba.length === rgba.length &&
      cachedTerrain.rgba.every((v, i) => v === rgba[i])
    ) {
      return cachedTerrain;
    }
    cachedTerrain = {
      width,
      height,
      rgba,
      revision: (cachedTerrain?.revision ?? 0) + 1,
    };
    return cachedTerrain;
  };

  return (options: ReadYrRadarOptions = {}) => {
    try {
      const m = memory();
      const scenario = m.u32(YR_SIDEBAR.scenario);
      const localHouse = m.u32(YR_SIDEBAR.house);
      if (!isPlausiblePointer(m, scenario, 0x34bc) || !isPlausiblePointer(m, localHouse, 0x5700)) return null;
      const frame = m.i32(YR_SIDEBAR.frame);
      if (frame < 0) return null;
      const lower = rect(m, YR_SIDEBAR.sidebarBounds);
      const aperture = rect(m, S + YR_RADAR.aperture);
      if (!lower || !aperture) return null;
      const radarRect: GameRenderRect = { ...aperture, x: lower.x + aperture.x };

      const stage = m.i32(S + YR_RADAR.stage);
      const activation = m.i32(S + YR_RADAR.activation);
      if (stage < 0 || stage > 5 || activation < 0 || activation > 4) return null;
      const animFrame = Math.max(0, Math.min(32, m.i32(S + YR_RADAR.animFrame)));
      const outlineColor: [number, number, number] = [
        m.u8(YR_RADAR.outlineColor),
        m.u8(YR_RADAR.outlineColor + 1),
        m.u8(YR_RADAR.outlineColor + 2),
      ];

      let mode: GameRenderRadar['mode'];
      if (stage === 0) {
        mode = 'emblem';
      } else if (stage >= 2) {
        mode = animFrame <= 0 ? 'emblem' : 'anim';
      } else if (activation === 1) {
        mode = 'minimap';
      } else if (activation === 2) {
        mode = 'scoreboard';
      } else if (activation === 3 || activation === 4) {
        mode = 'native';
      } else {
        mode = 'emblem';
      }

      if (mode !== 'minimap' && mode !== 'scoreboard') {
        if (m.u32(YR_SIDEBAR.scenario) !== scenario || m.u32(YR_SIDEBAR.house) !== localHouse) return null;
        return {
          mode,
          animFrame,
          mapRect: null,
          viewRect: null,
          outlineColor,
          terrain: null,
          blips: [],
          events: [],
        };
      }

      if (mode === 'scoreboard') {
        const scoreboard = readScoreboard(m);
        if (m.u32(YR_SIDEBAR.scenario) !== scenario || m.u32(YR_SIDEBAR.house) !== localHouse) return null;
        return {
          mode: 'scoreboard',
          animFrame: 32,
          mapRect: null,
          viewRect: null,
          outlineColor,
          terrain: null,
          blips: [],
          events: [],
          scoreboard,
        };
      }

      const relMap = rect(m, S + YR_RADAR.mapRect);
      const relView = rect(m, S + YR_RADAR.viewRect);
      const mapRect = relMap ? { ...relMap, x: lower.x + relMap.x } : null;
      const viewRect = relView ? { ...relView, x: lower.x + relView.x } : null;
      const zoomFactor = f32(m, S + YR_RADAR.zoomFactor);
      const baseX = m.i32(S + YR_RADAR.baseX);
      const baseY = m.i32(S + YR_RADAR.baseY);
      const shroudEnabled = m.i32(YR_RADAR.shroudEnabled) !== 0;

      const terrain = mapRect
        ? sampleTerrain(m, baseX, baseY, shroudEnabled, options.shroud ?? null, !!options.refreshTerrain)
        : null;
      const blips = mapRect
        ? readBlips(m, localHouse, frame, shroudEnabled, options.shroud ?? null, mapRect, baseX, baseY, zoomFactor)
        : [];
      const events = readEvents(m, radarRect, frame);

      if (m.u32(YR_SIDEBAR.scenario) !== scenario || m.u32(YR_SIDEBAR.house) !== localHouse) return null;
      return {
        mode: 'minimap',
        animFrame: 32,
        mapRect,
        viewRect,
        outlineColor,
        terrain,
        blips,
        events,
      };
    } catch {
      return null;
    }
  };
}
