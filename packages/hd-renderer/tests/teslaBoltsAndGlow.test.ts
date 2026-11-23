import { describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three/webgpu';
import { BeamSegmentBuffer, type BeamSpec, type EffectsLayer } from '../src/effects';
import { LiveEffectsDriver, type LiveBeam, type LiveEffects } from '../src/live/effects';
import { buildingLightSources } from '../src/live/buildingLights';
import type { LiveObject } from '../src/live/liveView';

function fakeEffectsLayer() {
  const setBeams = vi.fn();
  const layer = {
    enhancedBeams: false,
    setBeams,
  } as unknown as EffectsLayer;
  return { layer, setBeams };
}

describe('Tesla coil and Tesla trooper bolts and glow timing', () => {
  it('preserves YR PALETTE.PAL[5] yellow-gold AlternateColor bolts and PALETTE.PAL[10] electric-blue bolts with white core strand', () => {
    const { layer, setBeams } = fakeEffectsLayer();
    const driver = new LiveEffectsDriver(layer, () => false);
    driver.style = 'native';

    const coilBolt: LiveBeam = {
      source: { x: 40192, y: 24369, z: 924 },
      target: { x: 41600, y: 25984, z: 0 },
      kind: 'bolt',
      colour: [255, 255, 85], // YR PALETTE.PAL[5] (IsAlternateColor=yes: CoilBolt, OPCoilBolt, AssaultBolt)
    };
    const shkBolt: LiveBeam = {
      source: { x: 40210, y: 24445, z: 759 },
      target: { x: 41600, y: 25984, z: 0 },
      kind: 'bolt',
      colour: [82, 80, 255], // YR PALETTE.PAL[10] (IsAlternateColor=no: SHK ElectricBolt, TTNK TankBolt)
    };
    const effects: LiveEffects = { anims: [], bullets: [], particleSystems: [], beams: [coilBolt, shkBolt] };
    driver.push(effects, 937, 1.0, new Vector3());

    expect(setBeams).toHaveBeenCalledTimes(1);
    const specs = setBeams.mock.calls[0]![1] as BeamSpec[];
    expect(specs).toHaveLength(2);

    // Yellow-gold AlternateColor bolt must stay yellow (R == G >> B), never violet (B > G).
    const gold = specs[0]!.colour;
    expect(gold.x).toBeCloseTo(1, 3);
    expect(gold.y).toBeCloseTo(1, 3);
    // Round 2: faithful/native bolts are display-space one-pixel lines (display sRGB, not linear light).
    expect(gold.z).toBeCloseTo(85 / 255, 4);
    expect(gold.y).toBeGreaterThan(gold.z * 2.5);
    expect(specs.every((spec) => spec.display === true && spec.flank === true)).toBe(true);

    // Default electric-blue bolt stays blue (B >> R, G).
    const blue = specs[1]!.colour;
    expect(blue.z).toBeCloseTo(1, 3);
    expect(blue.z).toBeGreaterThan(blue.x * 3);

    // BeamSegmentBuffer writes 1 white strand (strand 0) + 2 coloured strands (strands 1..2) in faithful/native mode.
    const buf = new BeamSegmentBuffer();
    buf.set([specs[0]!], false);
    expect(buf.count).toBeGreaterThanOrEqual(3);
    const piecesPerStrand = buf.count / 3;
    expect(buf.colour.array[0]).toBe(1);
    expect(buf.colour.array[1]).toBe(1);
    expect(buf.colour.array[2]).toBe(1);
    const secondStrandBase = piecesPerStrand * 3;
    expect(buf.colour.array[secondStrandBase]).toBeCloseTo(1, 3);
    expect(buf.colour.array[secondStrandBase + 1]).toBeCloseTo(1, 3);
    expect(buf.colour.array[secondStrandBase + 2]).toBeCloseTo(85 / 255, 4);
  });

  it('tracks interpolated firer pose on active bolts without rebuilding when stationary', () => {
    const { layer, setBeams } = fakeEffectsLayer();
    const driver = new LiveEffectsDriver(layer, () => false);
    let firerWorld = new Vector3(10, 0.5, 20);
    driver.boltSource = (beam, out) => {
      if (!beam.firer) return false;
      out.copy(firerWorld);
      return true;
    };

    driver.push(
      {
        anims: [],
        bullets: [],
        particleSystems: [],
        beams: [
          {
            source: { x: 2560, y: 5120, z: 52 },
            target: { x: 3072, y: 5632, z: 0 },
            kind: 'bolt',
            colour: [82, 80, 255],
            firer: { id: 100, uid: 77, kind: 'infantry' },
          },
        ],
      },
      100,
      1.0,
      new Vector3(),
    );
    expect(setBeams).toHaveBeenCalledTimes(1);
    expect((setBeams.mock.calls[0]![1] as BeamSpec[])[0]!.from).toEqual(new Vector3(10, 0.5, 20));

    // Unchanged firer pose: syncBeamSources performs no redundant upload.
    driver.syncBeamSources(1.016);
    expect(setBeams).toHaveBeenCalledTimes(1);

    // Interpolated firer step: bolt origin follows the presented firer without flashing pulse lights (flash = false).
    firerWorld = new Vector3(10.25, 0.5, 20.125);
    driver.syncBeamSources(1.032);
    expect(setBeams).toHaveBeenCalledTimes(2);
    expect(setBeams.mock.calls[1]![2]).toBe(false);
    expect((setBeams.mock.calls[1]![1] as BeamSpec[])[0]!.from).toEqual(new Vector3(10.25, 0.5, 20.125));
  });

  it('extinguishes TESLA coil corona and pool when unpowered (activeAnim === "none") while keeping powered coils lit', () => {
    const baseCoil: LiveObject = {
      id: 1,
      uid: 501,
      type: 'TESLA',
      kind: 'building',
      owner: 0,
      x: 157 * 256 + 128,
      y: 95 * 256 + 128,
      z: 3 * 104,
      health: 1,
      facingRaw: 0,
      isSelected: false,
      buildState: 'done',
    };
    const powered = buildingLightSources(
      [{ ...baseCoil, activeAnim: 'shown' }],
      { sourceLights: 1 },
      () => [1, 1],
      () => false,
    );
    expect(powered).toHaveLength(1);
    expect(powered[0]!.glow).not.toBeNull();

    const offline = buildingLightSources(
      [{ ...baseCoil, activeAnim: 'none' }],
      { sourceLights: 1 },
      () => [1, 1],
      () => false,
    );
    expect(offline).toEqual([]);
  });
});
