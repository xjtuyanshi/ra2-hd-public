import { describe, expect, it } from 'vitest';
import { YR_BOLT_COLOR_ALTERNATE, YR_BOLT_COLOR_DEFAULT } from '../../src/ui/pages/game/hdBridge';

describe('YR EBolt palette constants', () => {
  it('matches YR 1.001 EBolt::DrawAll (0x4C28FD..0x4C290B) PALETTE.PAL[10] blue and PALETTE.PAL[5] yellow-gold', () => {
    // PALETTE.PAL[10] (RGB565 electric blue) for IsAlternateColor=no (SHK ElectricBolt, TTNK TankBolt).
    expect(YR_BOLT_COLOR_DEFAULT).toEqual([82, 80, 255]);
    // PALETTE.PAL[5] (electric yellow-gold) for IsAlternateColor=yes (TESLA CoilBolt/OPCoilBolt, SHK AssaultBolt).
    expect(YR_BOLT_COLOR_ALTERNATE).toEqual([255, 255, 85]);
  });
});
