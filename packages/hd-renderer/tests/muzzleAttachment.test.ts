import { BoxGeometry, Group, Mesh, Quaternion, Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import type { EffectsLayer } from '../src/effects';
import type { EffectArt } from '../src/live/effectArt';
import { engineAnchor, type EffectInstance } from '../src/live/effectSprites';
import { LiveEffectsDriver } from '../src/live/effects';
import { cardDepthPush, GROUND_DEPTH } from '../src/ra2/cardDepth';
import {
  attachedVoxelDepthBias,
  createVoxelNativeDepth,
  voxelBitmapBottom,
  voxelCardDelta,
  voxelFragmentRow,
} from '../src/ra2/voxelNativeDepth';
import { LEVEL_HEIGHT } from '../src/world';

const VIEW_FORWARD = new Vector3(-Math.sqrt(3 / 8), -0.5, -Math.sqrt(3 / 8));

function makeVehicleMeshes(
  pose: { x: number; y: number; z: number; bodyFacing: number; turretFacing: number },
  slopeNormal?: Vector3,
): { root: Group; parts: Mesh[]; anchor: Vector3 } {
  const root = new Group();
  root.position.set(pose.x / 256, (pose.z / 104) * LEVEL_HEIGHT, pose.y / 256);
  const yaw = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2 - pose.bodyFacing);
  if (slopeNormal) {
    const tilt = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), slopeNormal.clone().normalize());
    root.quaternion.copy(tilt.multiply(yaw));
  } else {
    root.quaternion.copy(yaw);
  }
  // Representative tank hull + turret + twin/recessed barrels in world cell units.
  const hull = new Mesh(new BoxGeometry(0.95, 0.36, 0.68));
  hull.position.set(0, 0.18, 0);
  const turretGroup = new Group();
  turretGroup.rotation.y = pose.bodyFacing - pose.turretFacing;
  const turret = new Mesh(new BoxGeometry(0.55, 0.28, 0.52));
  turret.position.set(0, 0.44, 0);
  const barrel = new Mesh(new BoxGeometry(0.75, 0.1, 0.24));
  barrel.position.set(0.38, 0.46, 0);
  turretGroup.add(turret, barrel);
  root.add(hull, turretGroup);
  root.updateMatrixWorld(true);
  return { root, parts: [hull, turret, barrel], anchor: root.position.clone() };
}

describe('attached vehicle muzzle flash depth and pose', () => {
  it('clears the firing 3D vehicle across all 32 facings and on slopes without piercing foreground buildings', () => {
    const slopes = [undefined, new Vector3(0.22, 0.95, 0.2), new Vector3(-0.2, 0.96, -0.18)];
    // Test both recessed roof/casemate muzzles (FV/MGTK/MTNK/YTNK) and twin lateral barrels (APOC/HTNK).
    const flhConfigs = [
      { forward: 0.28, lateral: 0, up: 0.52 },
      { forward: 0.62, lateral: 0.14, up: 0.48 },
      { forward: 0.62, lateral: -0.14, up: 0.48 },
    ];
    for (const slope of slopes) {
      for (let step = 0; step < 32; step++) {
        const turretFacing = (step / 32) * Math.PI * 2;
        const bodyFacing = ((step * 3) % 32) * ((Math.PI * 2) / 32);
        const unitX = 32 * 256;
        const unitY = 24 * 256;
        const unitZ = slope ? 676 : 624;
        const { parts, anchor } = makeVehicleMeshes({ x: unitX, y: unitY, z: unitZ, bodyFacing, turretFacing }, slope);
        const nativeDepth = createVoxelNativeDepth();
        nativeDepth.enabled = 1;
        nativeDepth.anchor.copy(anchor);
        nativeDepth.bottom = voxelBitmapBottom(parts, anchor, false);
        nativeDepth.bonus = 0;

        // Engine facing 0 = North (-1, -1 in leptons), clockwise.
        const dirX = -Math.cos(turretFacing) + Math.sin(turretFacing);
        const dirY = -Math.cos(turretFacing) - Math.sin(turretFacing);
        const norm = Math.hypot(dirX, dirY) || 1;
        const fx = dirX / norm;
        const fy = dirY / norm;
        const rx = -fy;
        const ry = fx;

        for (const flh of flhConfigs) {
          const muzX = unitX + (fx * flh.forward + rx * flh.lateral) * 256;
          const muzY = unitY + (fy * flh.forward + ry * flh.lateral) * 256;
          const muzZ = unitZ + flh.up * 104;
          const cardAnchor = engineAnchor(muzX, muzY, muzZ);
          const bias = attachedVoxelDepthBias(cardAnchor, -12, 12, parts, nativeDepth, 0.008, 0.009);
          expect(bias).toBeGreaterThanOrEqual(0);

          // Every pixel row py in [-12, 12] on the muzzle flash must render strictly nearer than every part corner at
          // that screen row.
          const corner = new Vector3();
          for (const py of [-12, -6, 0, 6, 12]) {
            const cardNearness = cardDepthPush(0, py) + 0.009 + bias;
            const unitRow = voxelFragmentRow(cardAnchor, anchor) + py;
            for (const mesh of parts) {
              const box = mesh.geometry.boundingBox!;
              for (let bits = 0; bits < 8; bits++) {
                corner
                  .set(
                    bits & 1 ? box.max.x : box.min.x,
                    bits & 2 ? box.max.y : box.min.y,
                    bits & 4 ? box.max.z : box.min.z,
                  )
                  .applyMatrix4(mesh.matrixWorld);
                // voxelNativeDepthNode evaluates all triangles of the unit at the same screen row (unitRow).
                const physical = corner.clone().sub(anchor).dot(VIEW_FORWARD);
                const delta =
                  (1 - 0.06) *
                  (physical +
                    (nativeDepth.bottom + Math.floor((nativeDepth.bottom - unitRow) / 3)) * GROUND_DEPTH);
                const voxelNearness = -corner.clone().sub(cardAnchor).dot(VIEW_FORWARD) + delta + 0.008;
                expect(cardNearness).toBeGreaterThan(voxelNearness);
              }
            }
          }

          // A building standing 2.5 cells in front (SE: +x, +y) of the vehicle must still have greater nearness than
          // the muzzle card so flashes behind foreground structures remain occluded.
          const buildingFrontNearness = 2.5 * 2 * Math.sqrt(3 / 8) + 24 * GROUND_DEPTH;
          const cardAtCentreNearness =
            -cardAnchor.clone().sub(anchor).dot(VIEW_FORWARD) + cardDepthPush(0, 0) + 0.009 + bias;
          expect(buildingFrontNearness).toBeGreaterThan(cardAtCentreNearness);
        }
      }
    }
  });

  it('clears physical 3D hulls for ungrounded naval and airborne units', () => {
    const { parts, anchor } = makeVehicleMeshes({
      x: 25 * 256,
      y: 18 * 256,
      z: 208,
      bodyFacing: (3 * Math.PI) / 4,
      turretFacing: (3 * Math.PI) / 4,
    });
    const nativeDepth = createVoxelNativeDepth();
    nativeDepth.enabled = 0;
    nativeDepth.anchor.copy(anchor);
    const cardAnchor = engineAnchor(25 * 256 + 40, 18 * 256 + 40, 280);
    const bias = attachedVoxelDepthBias(cardAnchor, -8, 8, parts, nativeDepth, 0.004, 0.005);
    const cardNearness = cardDepthPush(0, 0) + 0.005 + bias;
    const corner = new Vector3();
    for (const mesh of parts) {
      const box = mesh.geometry.boundingBox!;
      for (let bits = 0; bits < 8; bits++) {
        corner
          .set(
            bits & 1 ? box.max.x : box.min.x,
            bits & 2 ? box.max.y : box.min.y,
            bits & 4 ? box.max.z : box.min.z,
          )
          .applyMatrix4(mesh.matrixWorld);
        const voxelNearness = -corner.clone().sub(cardAnchor).dot(VIEW_FORWARD) + voxelCardDelta(corner, anchor, 0, 0) * 0 + 0.004;
        expect(cardNearness).toBeGreaterThan(voxelNearness);
      }
    }
  });

  it.each(['native', 'faithful', 'enhanced'] as const)(
    'records owner attachment metadata on %s muzzle cards without altering unattached cards',
    (style) => {
      const frame = { rect: [0, 0, 16, 16] as [number, number, number, number], offset: [-8, -8] as [number, number] };
      const hdFrame = {
        page: 0,
        rect: [0, 0, 48, 48] as [number, number, number, number],
        offset: [-8, -8] as [number, number],
      };
      const art = {
        ready: true,
        anim: () => ({
          art: { layer: 'air', start: 0, frameCount: 4, loopEnd: 4, loopStart: 0, loopCount: 1, rateFrames: 1 },
          sprite: { frames: [frame] },
          palette: 'fx:anim',
          remap: false,
        }),
        hdAnim: () => ({ scale: 3, frames: [hdFrame] }),
        hdPageState: () => ({ texture: {}, width: 64, height: 64 }),
      } as unknown as EffectArt;
      const driver = new LiveEffectsDriver({ setBeams() {} } as unknown as EffectsLayer, () => false);
      driver.style = style;
      driver.garnishEnabled = false;
      driver.push(
        {
          anims: [
            {
              id: 1,
              uid: 101,
              type: 'VTMUZZLE',
              x: 10000,
              y: 12000,
              z: 744,
              frame: 0,
              layer: 'ground',
              attachedTo: { id: 50, uid: 500, kind: 'vehicle' },
            },
            {
              id: 2,
              uid: 102,
              type: 'S_CLSN22',
              x: 10500,
              y: 12500,
              z: 624,
              frame: 0,
              layer: 'air',
            },
          ],
          bullets: [],
          particleSystems: [],
        },
        10,
        0,
        new Vector3(),
      );
      const cards: EffectInstance[] = [];
      driver.cards(art, () => 'fx:anim', cards);
      expect(cards).toHaveLength(2);
      expect(cards[0]!.pass).toBe('ground');
      expect(cards[0]!.attached).toEqual({
        uid: 500,
        kind: 'vehicle',
        x: 10000,
        y: 12000,
        z: 744,
        offset: [0, 0],
      });
      expect(cards[1]!.attached).toBeUndefined();
    },
  );
});
