import { Group, Vector3, type MeshBasicNodeMaterial } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import { BeamLayer, type BeamSpec, type EffectsLayer } from '../src/effects';
import { LiveEffectsDriver } from '../src/live/effects';
import { LiveView } from '../src/live/liveView';
import { PIXELS_PER_CELL_EDGE } from '../src/world';

describe('Prism beams and charge-turret pre-warming (Defect 3)', () => {
  it('draws BeamLayer without depth testing after scene objects so prism/tesla origins are never occluded', () => {
    const layer = new BeamLayer(uniform(0), uniform(0));
    const material = layer.mesh.material as MeshBasicNodeMaterial;
    expect(material.depthTest).toBe(false);
    expect(material.depthWrite).toBe(false);
    expect(material.transparent).toBe(true);
    // Over the effect passes (ground 6, air 7, top 8): the engine draws lasers and bolts after the anims.
    expect(layer.mesh.renderOrder).toBeGreaterThan(8);
  });

  it('draws flank strands as a bare line: no halo spreading the house colour over the core', () => {
    const layer = new BeamLayer(uniform(0), uniform(0));
    const spec = (flank: boolean): BeamSpec => ({
      from: new Vector3(0, 0, 0),
      to: new Vector3(1, 0, 0),
      colour: new Vector3(1, 0, 1),
      bolt: false,
      seed: 1,
      ...(flank ? { flank } : {}),
    });
    layer.setBeams([spec(false), spec(true)]);
    const enhanced = (layer as unknown as { buffer: { enhanced: { array: Float32Array } } }).buffer.enhanced.array;
    expect(Array.from(enhanced.slice(0, 2))).toEqual([0, -1]);
  });

  it('emits flanking outer-colour strands for thick house lasers while leaving ordinary 1-strand lasers untouched', () => {
    const captured: BeamSpec[][] = [];
    const effects = {
      enhancedBeams: false,
      setBeams(_now: number, specs: BeamSpec[]) {
        captured.push(specs);
      },
    } as unknown as EffectsLayer;
    const driver = new LiveEffectsDriver(effects, () => false);
    driver.style = 'native';

    driver.push(
      {
        anims: [],
        bullets: [],
        particleSystems: [],
        beams: [
          {
            source: { x: 2560, y: 2560, z: 624 },
            target: { x: 5120, y: 2560, z: 624 },
            kind: 'laser',
            colour: [254, 255, 255],
            outerColor: [0, 252, 255],
            thickness: 3,
          },
          {
            source: { x: 1000, y: 1000, z: 0 },
            target: { x: 2000, y: 1000, z: 0 },
            kind: 'laser',
            colour: [240, 0, 0],
          },
        ],
      },
      1,
      0,
      new Vector3(),
    );

    expect(captured).toHaveLength(1);
    const specs = captured[0]!;
    // Thick Prism laser (Thickness 3): the centre pass as one one-pixel line (polish5: a flat box, no longer split into
    // centre + half-pixel side lines), pass 2 at ±1 px (outer colour), pass 3 at ±2 px (half of it), all halo-free
    // additive lines (flank); then the plain red laser's single line = 6.
    expect(specs).toHaveLength(6);
    expect(specs.every((spec) => spec.flank === true)).toBe(true);
    expect(specs.slice(1, 5).every((spec) => spec.flash === false)).toBe(true);
    expect(specs[1]!.from.distanceTo(specs[0]!.from)).toBeCloseTo(1 / PIXELS_PER_CELL_EDGE, 6);
    expect(specs[2]!.from.distanceTo(specs[0]!.from)).toBeCloseTo(1 / PIXELS_PER_CELL_EDGE, 6);
    expect(specs[3]!.from.distanceTo(specs[0]!.from)).toBeCloseTo(2 / PIXELS_PER_CELL_EDGE, 6);
    // Added light, never white: cyan adds no red; the outer passes add less than the inner ones.
    expect(specs[1]!.colour.x).toBe(0);
    expect(specs[3]!.colour.z).toBeLessThan(specs[1]!.colour.z);
    expect(specs[5]!.colour.y).toBe(0);
    expect(specs[5]!.colour.x).toBeGreaterThan(0.2);
  });

  it('pre-warms SREF charge-1..3 turret variants while idle so stage transitions swap in one frame', () => {
    const prepared: Array<[string, string]> = [];
    const baseModel = { id: 'SREF', palette: 'unit', parts: [{ role: 'body', sections: [] }] };
    const view = {
      voxelUnits: {
        hasProjectionCandidate: (t: string) => t === 'SREF',
        hasProjection: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
        turretVariant: (t: string, idx: number) => (t === 'SREF' && idx >= 1 && idx <= 3 ? `charge-${idx}` : ''),
        prepare: (_model: unknown, _key: string, cacheKey: string, variant = '') => {
          prepared.push([cacheKey, variant]);
          return true;
        },
      },
      voxelSource: (artType: string, paletteKey: string, variant = '', turretIndex = 0) => ({
        model: baseModel,
        key: `${artType}@${paletteKey}`,
        cacheKey: `${artType}@${paletteKey}:t${turretIndex}#${variant}`,
        variant,
        spawnAway: false,
      }),
    };
    const visual = {
      type: 'SREF',
      mode: 'voxel',
      root: new Group(),
      alternateWarm: false,
    };
    const warm = (
      LiveView.prototype as unknown as { warmAlternate(this: typeof view, v: typeof visual, k: string): void }
    ).warmAlternate;

    // While projection manifest is still loading, hold alternateWarm = false so variants are retried once loaded.
    warm.call(view, visual, 'p0');
    expect(visual.alternateWarm).toBe(false);
    expect(prepared).toHaveLength(0);

    // Once loaded, prepares all 3 baked charge stages and marks alternateWarm = true.
    warm.call(view, visual, 'p0');
    expect(visual.alternateWarm).toBe(true);
    expect(prepared.map(([, v]) => v)).toEqual(['charge-1', 'charge-2', 'charge-3']);
  });
});
