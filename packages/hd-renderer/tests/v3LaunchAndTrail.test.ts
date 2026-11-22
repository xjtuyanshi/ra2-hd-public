import { BoxGeometry, Mesh, Vector3 } from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import type { EffectArt, ResolvedAnim } from '../src/live/effectArt';
import { LiveEffectsDriver, isEngulfingAirCard } from '../src/live/effects';
import { engineAnchor, type EffectInstance } from '../src/live/effectSprites';
import { COMBAT_ANIMS } from '../src/live/liveView';
import { CARD_CLEARANCE, GROUND_DEPTH, VERTICAL_DEPTH } from '../src/ra2/cardDepth';
import { MAX_PAINTER_BIAS } from '../src/ra2/painterOrder';
import { attachedVoxelDepthBias, createVoxelNativeDepth } from '../src/ra2/voxelNativeDepth';

function fakeV3Art(): EffectArt {
  const makeResolved = (
    id: string,
    w: number,
    h: number,
    opts: { translucent?: boolean; translucency?: number } = {},
  ): ResolvedAnim => ({
    id,
    art: {
      sprite: `anim:${id}`,
      palette: 'anim',
      start: 0,
      frameCount: 20,
      loopStart: 0,
      loopEnd: 20,
      loopCount: 1,
      rate: 225,
      normalized: false,
      rateFrames: 2,
      layer: 'air',
      hotW: w,
      visW: w,
      ...opts,
    },
    sprite: {
      palette: 'anim',
      remap: false,
      canvas: [w + 10, h + 10],
      frames: Array.from({ length: 20 }, (_, i) => ({
        rect: [i * w, 0, w, h] as [number, number, number, number],
        offset: [-Math.floor(w / 2), -Math.floor(h / 2)] as [number, number],
      })),
    },
    palette: 'fx:anim',
    remap: false,
  });

  const table: Record<string, ResolvedAnim> = {
    V3TAKOFF: makeResolved('V3TAKOFF', 42, 40, { translucent: true, translucency: 50 }),
    V3TRAIL: makeResolved('V3TRAIL', 15, 14),
  };
  return {
    ready: true,
    anim: (type: string) => table[type] ?? null,
    hdAnim: () => null,
    hdPageState: () => null,
  } as unknown as EffectArt;
}

const stubLayer = () => ({ enhancedBeams: false, setBeams: () => {} }) as never;

describe('V3 launch smoke (V3TAKOFF) and rocket trail (V3TRAIL) continuity', () => {
  it('preloads V3TAKOFF, V3TRAIL, HTRKPUFF and SMKPUFF in COMBAT_ANIMS so frame-0 puffs never drop', () => {
    for (const id of ['V3TAKOFF', 'V3TRAIL', 'HTRKPUFF', 'SMKPUFF']) {
      expect(COMBAT_ANIMS.test(id)).toBe(true);
    }
  });

  it('keeps V3TAKOFF (ZAdjust = -10) eligible for terrainDepth engulfment over the grounded 3D V3 launcher', () => {
    const art = fakeV3Art();
    const driver = new LiveEffectsDriver(stubLayer(), () => false);
    driver.style = 'native';

    // RocketLocomotionClass::Process (0x6623D5, 0x66255D, 0x66282B) spawns V3TAKOFF at V3->Location with ZAdjust = -10.
    driver.push(
      {
        anims: [
          {
            id: 1,
            uid: 501,
            type: 'V3TAKOFF',
            x: 21632,
            y: 27008,
            z: 0,
            frame: 3,
            stage: 3,
            frameCount: 20,
            layer: 'air',
            translucent: true,
            translucency: 50,
            zAdjust: -10,
          },
        ],
        bullets: [],
        particleSystems: [],
      },
      1480,
      1.0,
      new Vector3(),
    );

    const out: EffectInstance[] = [];
    driver.cards(art, (r) => r.palette, out);
    expect(out).toHaveLength(1);
    const takoff = out[0]!;
    expect(takoff.pass).toBe('air');
    expect(takoff.engineZ).toBeUndefined();
    expect(takoff.depthBias).toBeCloseTo(10 * GROUND_DEPTH, 6);
    expect(isEngulfingAirCard(takoff)).toBe(true);
  });

  it('locks newborn V3TRAIL to the airborne V3ROCKET nozzle during birth interpolation and detaches seamlessly on the next step', () => {
    const art = fakeV3Art();
    const driver = new LiveEffectsDriver(stubLayer(), () => false);
    driver.style = 'native';

    // Airborne V3ROCKET at (22000, 26800, 720) on logic frame 1490.
    driver.airborneTrailOwner = (x, y, z) =>
      x === 22000 && y === 26800 && z === 720 ? { uid: 9001, kind: 'aircraft' } : null;

    driver.push(
      {
        anims: [
          {
            id: 10,
            uid: 601,
            type: 'V3TRAIL',
            x: 22000,
            y: 26800,
            z: 720,
            frame: 0,
            stage: 0,
            frameCount: 20,
            layer: 'air',
            zAdjust: 0,
          },
        ],
        bullets: [],
        particleSystems: [],
      },
      1490,
      1.0,
      new Vector3(),
    );

    const birthOut: EffectInstance[] = [];
    driver.cards(art, (r) => r.palette, birthOut);
    expect(birthOut).toHaveLength(1);
    const birthPuff = birthOut[0]!;
    expect(birthPuff.attached?.uid).toBe(9001);
    expect(birthPuff.baseDepthBias).toBe(0);
    // V3TRAIL must NOT trigger whole-object building/ground capture even when clearing the airborne rocket's tail fins.
    expect(isEngulfingAirCard(birthPuff)).toBe(false);

    // Airborne rocket mesh with tail fins extending [-0.25, +0.25] around the nozzle at (0, 0, 0), climbing away.
    const rocketMesh = new Mesh(new BoxGeometry(1.6, 0.5, 0.5));
    rocketMesh.geometry.translate(0.8, 0, 0); // Origin (0, 0, 0) at tail nozzle, nose at +1.6
    rocketMesh.position.copy(birthPuff.anchor);
    rocketMesh.rotation.y = Math.PI * 0.75; // Climbing North-West (away from camera)
    rocketMesh.updateMatrixWorld(true);
    const nativeDepth = createVoxelNativeDepth();
    nativeDepth.enabled = 0; // Airborne: physical 3D depth
    const bias = attachedVoxelDepthBias(birthPuff.anchor, -7, 7, [rocketMesh], nativeDepth, 0.06, MAX_PAINTER_BIAS);
    expect(bias).toBeGreaterThan(0);
    // Card push at py = 0 plus computed bias strictly clears every corner of the airborne rocket's tail fins.
    const viewForward = new Vector3(-Math.sqrt(3 / 8), -0.5, -Math.sqrt(3 / 8));
    const cardNearnessAtNozzle = CARD_CLEARANCE + MAX_PAINTER_BIAS + bias + 0 * VERTICAL_DEPTH;
    const finCorner = new Vector3(0, 0.25, 0.25).applyMatrix4(rocketMesh.matrixWorld);
    const finNearness = -finCorner.clone().sub(birthPuff.anchor).dot(viewForward) + 0.06;
    expect(cardNearnessAtNozzle).toBeGreaterThan(finNearness);

    // Next logic frame (1491): rocket moved on to (22040, 26760, 760); Puff #601 detaches and stays at (22000, 26800, 720)
    // with zero jump from its alpha=1 endpoint!
    driver.airborneTrailOwner = (x, y, z) =>
      x === 22040 && y === 26760 && z === 760 ? { uid: 9001, kind: 'aircraft' } : null;
    driver.push(
      {
        anims: [
          {
            id: 10,
            uid: 601,
            type: 'V3TRAIL',
            x: 22000,
            y: 26800,
            z: 720,
            frame: 0,
            stage: 0,
            frameCount: 20,
            layer: 'air',
            zAdjust: 0,
          },
        ],
        bullets: [],
        particleSystems: [],
      },
      1491,
      1.066,
      new Vector3(),
    );

    const agedOut: EffectInstance[] = [];
    driver.cards(art, (r) => r.palette, agedOut);
    expect(agedOut).toHaveLength(1);
    const agedPuff = agedOut[0]!;
    expect(agedPuff.attached).toBeUndefined();
    expect(agedPuff.depthBias).toBeUndefined();
    expect(agedPuff.anchor).toEqual(engineAnchor(22000, 26800, 720));
  });
});
