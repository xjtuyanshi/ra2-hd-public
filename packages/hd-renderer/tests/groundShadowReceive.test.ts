import { describe, expect, it } from 'vitest';
import { DataTexture, Group, Mesh, RedFormat, Scene, Texture, UnsignedByteType, Vector3, Vector4 } from 'three/webgpu';
import { AtmosphereNodes } from '../src/atmosphere';
import type { Ra2Cache } from '../src/ra2/cache';
import {
  SpriteLayer,
  frameOccupancy,
  readIndexedOccupancy,
  shadowTexelAt,
  type SpriteInstance,
} from '../src/ra2/sprites';
import { spriteLookFor, voxelShadowFollowsSun } from '../src/ra2/spriteLook';
import {
  ENGINE_SHADOW_OPACITY,
  VEHICLE_SHADOW_RECEIVE,
  receivedShadowLight,
  sceneShpShadowOpacity,
  voxelShadowOverlapScale,
} from '../src/ra2/voxelShadow';
import { meshTintOf, setMeshObjectTint } from '../src/objectTint';
import type { SpriteFrame } from '../../ra2-assets/src/manifest';

describe('vehicle shadow over a building shadow', () => {
  it('keeps the engine shadow direction while buildings and trees keep the art shadows', () => {
    expect(voxelShadowFollowsSun(1, 0)).toBe(false);
    expect(voxelShadowFollowsSun(0.5, 0)).toBe(false);
    expect(voxelShadowFollowsSun(1, 1)).toBe(true);
    expect(voxelShadowFollowsSun(0, 1)).toBe(false);
  });

  it('darkens once, by the denser of the two (max, not A over B), at any cover', () => {
    const shp = sceneShpShadowOpacity(true, 1.15);
    expect(shp).toBeCloseTo(Math.min(0.9, ENGINE_SHADOW_OPACITY * 1.15), 12);
    expect(sceneShpShadowOpacity(false, 1.15)).toBe(ENGINE_SHADOW_OPACITY);
    for (const unit of [0.2, 0.5, 0.78, 0.95]) {
      expect(voxelShadowOverlapScale(unit, 0, shp)).toBe(1);
      for (const cover of [0.25, 0.5, 1]) {
        const under = cover * shp;
        const drawn = unit * voxelShadowOverlapScale(unit, cover, shp);
        // Black layer of opacity `drawn` blended over the building's shadow.
        const total = 1 - (1 - under) * (1 - drawn);
        expect(total).toBeCloseTo(Math.max(under, unit), 12);
      }
    }
    // Inside a full building shadow the tank's contact shadow (0.78) adds nothing: no black smudge under it.
    expect(voxelShadowOverlapScale(0.78, 1, shp)).toBe(0);
  });

  it('darkens a vehicle body in a building shadow towards, not to, the ground ratio', () => {
    const shp = sceneShpShadowOpacity(true, 1.15);
    const ratio = Math.pow(1 - shp, 1 / 2.2);
    expect(receivedShadowLight(0, shp)).toBe(1);
    expect(receivedShadowLight(1, shp)).toBeCloseTo(1 - VEHICLE_SHADOW_RECEIVE * (1 - ratio), 12);
    expect(receivedShadowLight(1, shp)).toBeGreaterThan(ratio);
    expect(receivedShadowLight(0.5, shp)).toBeCloseTo((1 + receivedShadowLight(1, shp)) / 2, 12);
    expect(receivedShadowLight(1, shp, 0)).toBe(1);
    // The middle level (owner, 2026-11-17): clearly in shadow, about 0.8 of the lit body, not the 0.61 of the first value.
    expect(receivedShadowLight(1, shp)).toBeGreaterThan(0.78);
    expect(receivedShadowLight(1, shp)).toBeLessThan(0.82);
    expect(receivedShadowLight(1, shp, 0.6)).toBeLessThan(0.62);
  });

  it('composes the ground shade with the picture tint of the unit a part belongs to', () => {
    const root = new Group();
    const hull = new Group();
    const part = new Mesh();
    root.add(hull);
    hull.add(part);
    expect(meshTintOf(part).toArray()).toEqual([1, 0, 0, 0]);
    root.userData.groundShade = 0.6;
    expect(meshTintOf(part).x).toBeCloseTo(0.6, 12);
    setMeshObjectTint(part, { light: 0.5, add: [0, 0, 24 / 31] });
    const tint = meshTintOf(part);
    expect(tint.x).toBeCloseTo(0.3, 12);
    expect(tint.y).toBe(24);
    delete root.userData.groundShade;
    expect(meshTintOf(part)).toBe(part.userData.objectTint as Vector4);
  });
});

describe('sprite layer ground shadow probe', () => {
  // A 16 x 16 indexed atlas: a building shadow frame at (0, 0, 8, 8) whose left half (x < 4) is opaque.
  const W = 16;
  const bytes = new Uint8Array(W * W);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 4; x++) bytes[y * W + x] = 12;
  const frame: SpriteFrame = { rect: [0, 0, 8, 8], offset: [-4, -4] };
  const painter = { x: 0, z: 0, foundation: [1, 1] } as unknown as SpriteInstance['painter'];

  function layer(instances: SpriteInstance[]) {
    const nodes = new AtmosphereNodes();
    const atlas = new DataTexture(bytes, W, W, RedFormat, UnsignedByteType);
    const cache = {
      nodes,
      paletteAtlas: new DataTexture(new Uint8Array(256 * 4), 256, 1),
      paletteRow: new Map([['unit', 0]]),
      manifest: { spriteAtlas: { width: W, height: W } },
      spriteAtlas: new Texture(),
    } as unknown as Ra2Cache;
    const sprites = new SpriteLayer(cache, instances, instances.length, { texture: atlas, width: W, height: W });
    const scene = new Scene();
    scene.add(sprites.mesh);
    return { nodes, sprites, scene };
  }

  it('reads the indexed mask under a ground point through the inverse decal placement', () => {
    const near = (a: [number, number], b: [number, number]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 9));
    near(shadowTexelAt({ anchor: new Vector3(), frame }, 0, 0), [4, 4]);
    // One cell along x is 30 px right and 15 down on screen; along z 30 px left and 15 down.
    near(shadowTexelAt({ anchor: new Vector3(), frame }, 0.1, 0), [7, 5.5]);
    near(shadowTexelAt({ anchor: new Vector3(1, 0, 1), frame }, 1, 1.1), [1, 5.5]);
    const occupancy = readIndexedOccupancy({ texture: new DataTexture(bytes, W, W), width: W, height: W })!;
    expect(frameOccupancy(occupancy, W, W, frame.rect, 1.5, 4.5)).toBe(1);
    expect(frameOccupancy(occupancy, W, W, frame.rect, 6.5, 4.5)).toBe(0);
    expect(frameOccupancy(occupancy, W, W, frame.rect, 3.5, 4.5)).toBeCloseTo(6 / 9, 12);
    // Texels outside the frame's rect count as empty even where the atlas has art.
    expect(frameOccupancy(occupancy, W, W, [0, 0, 2, 8], 2.5, 4.5)).toBeCloseTo(3 / 9, 12);
  });

  it('counts only shadows that keep the art place, on its level, of a shown layer', () => {
    const building: SpriteInstance = { anchor: new Vector3(), frame, palette: 'unit', push: 0, shadow: true, painter };
    const unitShadow: SpriteInstance = { anchor: new Vector3(), frame, palette: 'unit', push: 0, shadow: true };
    const body: SpriteInstance = { anchor: new Vector3(), frame, palette: 'unit', push: 0, shadow: false, painter };
    const { nodes, sprites, scene } = layer([unitShadow, body]);
    try {
      expect(spriteLookFor(nodes).shadowProbes.has(sprites)).toBe(true);
      // Ground point over texel (1.5, 4.5): screen (-2.5, 0.5) from the draw point.
      const x = (-2.5 / 30 + 0.5 / 15) / 2;
      const z = (0.5 / 15 - -2.5 / 30) / 2;
      expect(sprites.groundShadowAt(x, z, 0)).toBe(0);
      sprites.setInstances([unitShadow, building, body]);
      expect(sprites.groundShadowAt(x, z, 0)).toBe(1);
      expect(sprites.groundShadowAt(0.1, 0, 0)).toBe(0);
      expect(sprites.groundShadowAt(5, 5, 0)).toBe(0);
      expect(sprites.groundShadowAt(x, z, 2)).toBe(0); // other ground (a cliff top or a deck)
      sprites.setInstances([{ ...building, painter: undefined, terrainShadow: true }]);
      expect(sprites.groundShadowAt(x, z, 0)).toBe(1);
      sprites.mesh.visible = false;
      expect(sprites.groundShadowAt(x, z, 0)).toBe(0);
      sprites.mesh.visible = true;
      scene.remove(sprites.mesh);
      expect(sprites.groundShadowAt(x, z, 0)).toBe(0); // a warm-up layer outside the scene
      sprites.mesh.dispose();
      expect(spriteLookFor(nodes).shadowProbes.has(sprites)).toBe(false);
    } finally {
      nodes.dispose();
    }
  });
  it('answers the same with many shadows in one layer (ground-block index) as the frame mask says', () => {
    // 400 terrain-object shadows on a 20 x 20 grid of cells, some negative: more than the size that builds the index.
    const shadows: SpriteInstance[] = [];
    for (let i = 0; i < 400; i++)
      shadows.push({
        anchor: new Vector3((i % 20) * 3 - 20, 0, Math.floor(i / 20) * 3 - 20),
        frame,
        palette: 'unit',
        push: 0,
        shadow: true,
        terrainShadow: true,
      });
    const { nodes, sprites } = layer(shadows);
    try {
      const occupancy = readIndexedOccupancy({ texture: new DataTexture(bytes, W, W), width: W, height: W })!;
      let covered = 0;
      for (let k = 0; k < 4000; k++) {
        // Deterministic points: half beside a shadow's draw point, half scattered, some outside every box.
        const near = k % 2 === 0 ? shadows[(k * 31) % shadows.length]!.anchor : null;
        const x = near ? near.x + (((k * 7919) % 61) - 30) / 100 : ((k * 7919) % 9000) / 100 - 30;
        const z = near ? near.z + (((k * 104729) % 61) - 30) / 100 : ((k * 104729) % 9000) / 100 - 30;
        let expected = 0;
        for (const s of shadows) {
          const [tx, ty] = shadowTexelAt(s, x, z);
          expected = Math.max(expected, frameOccupancy(occupancy, W, W, frame.rect, tx, ty));
        }
        expect(sprites.groundShadowAt(x, z, 0)).toBe(expected);
        if (expected > 0) covered++;
      }
      expect(covered).toBeGreaterThan(20);
    } finally {
      sprites.mesh.dispose();
      nodes.dispose();
    }
  });
});
