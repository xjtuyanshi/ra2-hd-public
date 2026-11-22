import { DataTexture, Group, MeshBasicNodeMaterial, Vector3, type InstancedBufferAttribute } from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import { AtmosphereNodes } from '../src/atmosphere';
import type { EffectsLayer } from '../src/effects';
import type { EffectArt } from '../src/live/effectArt';
import {
  EffectSpriteLayer,
  MESH_IDLE_SECONDS,
  engineAnchor,
  engineDepth,
  engineZAdjustBias,
  type EffectInstance,
} from '../src/live/effectSprites';
import {
  DETONATION_Z_ADJUST,
  LiveEffectsDriver,
  isEngulfingAirCard,
  type LiveAnim,
} from '../src/live/effects';
import { BuildingVisualHistory } from '../src/live/buildingVisualHistory';
import { LiveView } from '../src/live/liveView';
import { NOT_CAPTURED_CODE, encodeAnchorCode, objectDepthCombine, reduceObjectDepth } from '../src/objectDepth';
import type { Ra2Cache } from '../src/ra2/cache';
import { GROUND_DEPTH, cardDepthPush } from '../src/ra2/cardDepth';
import { FRONT_DISTANCE, engulfAnchor, type EngulfFire, type EngulfObject } from '../src/ra2/fireEngulf';
import { unpackEffectDrawRadius } from '../src/ra2/fireballDepth';
import { MapLightGrade } from '../src/ra2/mapLighting';
import { MAX_PAINTER_BIAS, painterObject } from '../src/ra2/painterOrder';
import { SpriteLayer, type SpriteInstance } from '../src/ra2/sprites';
import { TerrainDepth } from '../src/terrainDepth';
import { LEVEL_HEIGHT, PIXELS_PER_CELL_EDGE } from '../src/world';
import { anchor, horizontal, right, toCamera, up } from './fixtures/fireball';

const near = 0.1;
const far = 400;
const normalized = (nearness: number) => (150 - near - nearness) / (far - near);

function makeCache(): Ra2Cache {
  const texture = new DataTexture(new Uint8Array(256 * 4), 256, 1);
  return {
    nodes: new AtmosphereNodes(),
    spriteAtlas: texture,
    paletteAtlas: texture,
    paletteRow: new Map([
      ['unit', 0],
      ['anim', 0],
    ]),
    manifest: { spriteAtlas: { width: 256, height: 1 } },
    mapLight: new MapLightGrade(
      { width: 2, height: 2, z: new Uint8Array(4), exists: new Uint8Array(4).fill(1) },
      { ambient: 1, level: 0, ground: 0, red: 1, green: 1, blue: 1 },
    ),
  } as unknown as Ra2Cache;
}

describe('warhead detonation depth and whole-object engulfment (Defect 2)', () => {
  it.each(['native', 'faithful', 'enhanced'] as const)(
    'keeps zAdjust = -15 warhead detonations eligible for terrainDepth while locking explicit building fires (%s)',
    (style) => {
      const texture = new DataTexture(new Uint8Array(256 * 4), 256, 1);
      const frame = {
        rect: [0, 0, 52, 52] as [number, number, number, number],
        offset: [-26, -26] as [number, number],
      };
      const hdFrame = {
        page: 0,
        rect: [0, 0, 156, 156] as [number, number, number, number],
        offset: [-26, -26] as [number, number],
      };
      const art = {
        ready: true,
        anim: () => ({ art: { layer: 'air', start: 0, frameCount: 1 }, sprite: { frames: [frame] } }),
        hdAnim: () => ({ scale: 3, frames: [hdFrame] }),
        hdPageState: () => ({ texture, width: 256, height: 1 }),
      } as unknown as EffectArt;
      const driver = new LiveEffectsDriver({ setBeams() {} } as unknown as EffectsLayer, () => false);
      driver.style = style;
      driver.garnishEnabled = false;

      const anims: LiveAnim[] = [
        // BulletClass::Detonate (0x469C7C / 0x46A2DF -> 0x48ACE0) passes ZAdjust = -15 to every warhead impact.
        { id: 1, uid: 1, type: 'APOCEXP', x: 10000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -DETONATION_Z_ADJUST },
        { id: 2, uid: 2, type: 'S_CLSN30', x: 12000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -DETONATION_Z_ADJUST },
        { id: 3, uid: 3, type: 'PIFFPIFF', x: 14000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -DETONATION_Z_ADJUST },
        { id: 4, uid: 4, type: 'TSTIMPCT', x: 16000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -DETONATION_Z_ADJUST },
        { id: 5, uid: 5, type: 'HTRKPUFF', x: 18000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -DETONATION_Z_ADJUST },
        // Rocket smoke trailer: zAdjust = 0, should not trigger terrainDepth capture.
        { id: 6, uid: 6, type: 'V3TRAIL', x: 20000, y: 10000, z: 900, frame: 0, layer: 'air', zAdjust: 0 },
        // Building damage fire (even a small -10 offset on a 1x1 foundation) & interior -100 anim lock engineZ.
        { id: 7, uid: 7, type: 'FIRE01', x: 22000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -10 },
        { id: 8, uid: 8, type: 'APOCEXP', x: 24000, y: 10000, z: 624, frame: 0, layer: 'air', zAdjust: -100 },
      ];
      driver.push({ anims, bullets: [], particleSystems: [] }, 1, 0, new Vector3());
      const cards: EffectInstance[] = [];
      driver.cards(art, () => 'anim', cards);
      expect(cards).toHaveLength(8);

      // All 5 warhead detonations retain their 15-row fallback depthBias WITHOUT setting engineZ, and qualify for engulfment.
      for (const i of [0, 1, 2, 3, 4]) {
        expect(cards[i]!.engineZ).toBeUndefined();
        expect(cards[i]!.depthBias).toBeCloseTo(DETONATION_Z_ADJUST * GROUND_DEPTH, 12);
        expect(isEngulfingAirCard(cards[i]!)).toBe(true);
      }

      // Zero-bias smoke trail does not trigger object capture.
      expect(cards[5]!.engineZ).toBeUndefined();
      expect(cards[5]!.depthBias).toBeUndefined();
      expect(isEngulfingAirCard(cards[5]!)).toBe(false);

      // Explicit building fire & interior -100 anim lock engineZ and stay out of object-depth engulfment.
      for (const i of [6, 7]) {
        expect(cards[i]!.engineZ).toBe(true);
        expect(isEngulfingAirCard(cards[i]!)).toBe(false);
      }

      const cache = { paletteAtlas: texture, paletteRow: new Map([['anim', 0]]) } as unknown as Ra2Cache;
      const atlas = { texture, width: 256, height: 1 };
      const layer = new EffectSpriteLayer(cache, () => atlas, undefined, () => atlas);
      try {
        layer.setInstances(cards, 0);
        const page = [
          ...(layer as unknown as { meshes: Map<string, { style: InstancedBufferAttribute }> }).meshes.values(),
        ][0]!;
        const rows = cards.map((_, i) =>
          style === 'enhanced'
            ? { packed: page.style.getX(i), bias: page.style.getZ(i) }
            : { packed: page.style.getY(i), bias: page.style.getW(i) },
        );
        // Exactly 2 instances (FIRE01 -10 and -100 interior anim) carry ENGINE_Z_FLAG in GPU buffers.
        expect(rows.filter((r) => unpackEffectDrawRadius(r.packed).engineZ)).toHaveLength(2);
        // All 5 warhead detonations still upload MAX_PAINTER_BIAS + 15 * GROUND_DEPTH as fallback depthBias.
        const warheadBiased = rows.filter(
          (r) =>
            !unpackEffectDrawRadius(r.packed).engineZ &&
            Math.abs(r.bias - (MAX_PAINTER_BIAS + DETONATION_Z_ADJUST * GROUND_DEPTH)) < 1e-5,
        );
        expect(warheadBiased).toHaveLength(5);
      } finally {
        layer.setInstances([], MESH_IDLE_SECONDS + 1);
        texture.dispose();
      }
    },
  );

  it('activates updateFireEngulf for impact and electric warheads and covers vehicles plus short/medium/tall buildings', () => {
    const cache = makeCache();
    const depth = new TerrainDepth(FRONT_DISTANCE);
    const sprites = new SpriteLayer(cache, [], 8, undefined, null, null, null, depth);
    const makeBldg = (uid: number, nwX: number, nwZ: number, w: number, h: number, roofRows: number): SpriteInstance => {
      const painter = { ...painterObject(2, 0), uid, x: nwX, z: nwZ, foundation: [w, h] as const };
      return {
        anchor: new Vector3(nwX, anchor.y, nwZ),
        frame: { rect: [0, 0, w * 60, roofRows + (w + h) * 15], offset: [-(w * 30), -roofRows] },
        palette: 'unit',
        push: 0,
        shadow: false,
        painter,
      };
    };

    // Short (GAPOWR 2x2), Medium (GACNST 4x4), Tall (NATECH 3x3), plus a 3D vehicle at the impact point.
    const gapowr = makeBldg(10, anchor.x - 1, anchor.z - 1, 2, 2, 45);
    const gacnst = makeBldg(11, anchor.x - 2, anchor.z - 2, 4, 4, 80);
    const natech = makeBldg(12, anchor.x - 1.5, anchor.z - 1.5, 3, 3, 130);
    sprites.setInstances([gapowr, gacnst, natech]);

    const setCode = vi.fn();
    const tankRoot = new Group();
    tankRoot.position.copy(anchor);
    const visuals = new Map<number, { root: Group; mode: string; painter?: SpriteInstance['painter']; engulf?: EngulfObject }>([
      [1, { root: tankRoot, mode: 'voxel', painter: { ...painterObject(2, 0), uid: 1 } }],
      [10, { root: new Group(), mode: 'library-sprite', painter: gapowr.painter }],
      [11, { root: new Group(), mode: 'library-sprite', painter: gacnst.painter }],
      [12, { root: new Group(), mode: 'library-sprite', painter: natech.painter }],
    ]);

    const impactCard: EffectInstance = {
      anchor: anchor.clone(),
      frame: { rect: [0, 0, 20, 20], offset: [-10, -10] },
      palette: 'anim',
      alpha: 1,
      push: 0,
      draw: 'card',
      pass: 'air',
      depth: engineDepth(anchor.x * 256, anchor.z * 256, 0),
      glow: false,
      category: 'impact',
      depthBias: engineZAdjustBias(-DETONATION_Z_ADJUST),
    };

    const view = {
      hd: {
        terrainDepth: depth,
        effects: { appendExplosionFootprints: (_fires: unknown, count: number) => count },
        view: {
          camera: {
            matrixWorld: {
              elements: [
                right.x, right.y, right.z, 0,
                up.x, up.y, up.z, 0,
                toCamera.x, toCamera.y, toCamera.z, 0,
                0, 0, 0, 1,
              ],
            },
          },
        },
      },
      engulfRight: new Vector3(),
      engulfUp: new Vector3(),
      engulfActive: false,
      engulfFires: [] as EngulfFire[],
      engulfBounds: { x: 0, y: 0, width: 0, height: 0 },
      effectInstances: [impactCard],
      buildingVisualHistory: new BuildingVisualHistory(),
      visuals,
      spriteBatch: new Map<string, SpriteInstance[]>([['map', [gapowr, gacnst, natech]]]),
      current: {
        byUid: new Map([
          [1, { kind: 'vehicle' }],
          [10, { kind: 'building', z: (anchor.y / LEVEL_HEIGHT) * 104 }],
          [11, { kind: 'building', z: (anchor.y / LEVEL_HEIGHT) * 104 }],
          [12, { kind: 'building', z: (anchor.y / LEVEL_HEIGHT) * 104 }],
        ]),
      },
      world: { terrain: { heightAt: () => 0 } },
      voxelUnits: { setCaptureCode: setCode, captureRadius: () => 0.7 },
      sprites,
      pageLayers: new Map(),
      spriteCaptureCode: (instance: SpriteInstance) =>
        visuals.get(instance.painter?.uid ?? -1)?.engulf?.code ?? NOT_CAPTURED_CODE,
    };

    const update = (LiveView.prototype as unknown as { updateFireEngulf(this: typeof view): void }).updateFireEngulf;
    try {
      depth.reference.value.copy(anchor);
      depth.horizontal.value.set(horizontal.x, horizontal.z);
      update.call(view);
      expect(depth.needed).toBe(true);
      // Vehicle + all three buildings centred at `anchor` get capture code 0 (< FRONT_DISTANCE = 1.5 -> COVER).
      for (const uid of [1, 10, 11, 12]) {
        expect(visuals.get(uid)!.engulf!.code).toBeCloseTo(0, 6);
      }

      // Verify every pixel of an impact card at a tall building's centre now passes depth test over its facade
      // (whereas the bare 15-row zAdjust bias without terrainDepth was occluded by 30..68-row building profiles).
      const facadeNearness = anchor.dot(toCamera) + 60 * GROUND_DEPTH;
      const cardBaseNearness = anchor.dot(toCamera) + cardDepthPush(0, -20) + engineZAdjustBias(-DETONATION_Z_ADJUST);
      expect(normalized(cardBaseNearness)).toBeGreaterThan(normalized(facadeNearness)); // Previously clipped!

      const bldgCentre = { x: 0, y: 0, z: 0 };
      engulfAnchor(anchor, [3, 3], anchor.x - 1.5, anchor.z - 1.5, bldgCentre);
      const [r, g] = encodeAnchorCode(0, 1);
      const combined = objectDepthCombine(
        normalized(cardBaseNearness),
        reduceObjectDepth([{ depth: normalized(facadeNearness), r, g }], near, far, 150),
        0,
        FRONT_DISTANCE,
        near,
        far,
        150,
      );
      expect(combined).toBeLessThan(normalized(facadeNearness)); // Now cleanly covers the target!

      // Conversely, a blast behind the back corner of a 4x4 GACNST (dCode = 1.5 * sqrt(2) > 1.5) stays behind its roof.
      const backFireCode = -1.5 * Math.SQRT2;
      const behindRoof = objectDepthCombine(
        normalized(cardBaseNearness),
        reduceObjectDepth([{ depth: normalized(facadeNearness), r, g }], near, far, 150),
        backFireCode,
        FRONT_DISTANCE,
        near,
        far,
        150,
      );
      expect(behindRoof).toBeGreaterThan(normalized(facadeNearness));

      // Ground impacts retain exact engine anchor projection (zero synthetic vertical shift).
      const groundAt = engineAnchor(34048, 27136, 624);
      expect(groundAt.y).toBeCloseTo((624 / 104) * LEVEL_HEIGHT, 12);
    } finally {
      sprites.mesh.geometry.dispose();
      (sprites.mesh.material as MeshBasicNodeMaterial).dispose();
      sprites.mesh.dispose();
      depth.dispose();
      cache.nodes!.dispose();
      cache.spriteAtlas.dispose();
    }
  });
});
