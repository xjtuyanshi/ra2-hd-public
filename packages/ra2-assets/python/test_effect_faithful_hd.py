#!/usr/bin/env python3
"""Asset-free unit tests for `effect_faithful_hd.py`."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import effect_faithful_hd as efh


class TestEffectFaithfulHd(unittest.TestCase):
    def test_premultiplied_srgb_has_zero_fringe_on_snow_and_dark(self) -> None:
        # Warm yellow-orange flame colour over semi-transparent anti-aliased ramp
        alphas = np.linspace(0.0, 1.0, 64, dtype=np.float32)[None, :]
        flame_srgb = np.array([[[255, 190, 48]]], dtype=np.uint8)
        flame_lin = np.repeat(efh.srgb_to_linear(flame_srgb), 64, axis=1)

        rgba = efh.encode_premultiplied_srgb_rgba(flame_lin, alphas)
        self.assertTrue((rgba[:, 0, :3] == 0).all())
        self.assertEqual(int(rgba[0, 0, 3]), 0)
        self.assertEqual(int(rgba[0, -1, 3]), 255)

        # Simulate WebGPU rgba8unorm-srgb decode + One / OneMinusSrcAlpha blend
        dec_rgb = efh.srgb_to_linear(rgba[..., :3])
        dec_a = rgba[..., 3:4].astype(np.float32) / 255.0

        for bg_u8 in ((35, 38, 42), (230, 236, 242)):
            bg_lin = efh.srgb_to_linear(np.array([[bg_u8]], dtype=np.uint8))
            gpu_blend = dec_rgb + (1.0 - dec_a) * bg_lin
            ideal_blend = flame_lin * dec_a + (1.0 - dec_a) * bg_lin
            max_err = float(np.abs(gpu_blend - ideal_blend).max())
            # Within 8-bit sRGB rounding (< 0.004 linear, zero dark/bright fringe!)
            self.assertLess(max_err, 0.005)

    def test_end_to_end_dedup_strobe_and_residency_buckets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            efx_dir = root / 'effects'
            (efx_dir / 'palettes').mkdir(parents=True)
            out_dir = root / 'effects-hd'

            # Synthetic 256x1 anim & palette PNGs
            pal = np.zeros((1, 256, 3), dtype=np.uint8)
            pal[0, 1] = (250, 180, 40)   # bright flame
            pal[0, 2] = (90, 92, 96)     # charcoal smoke
            pal[0, 20] = (200, 30, 30)   # unit remap index (should be skipped when palette == 'unit')
            Image.fromarray(pal, 'RGB').save(efx_dir / 'palettes/anim.png')
            Image.fromarray(pal, 'RGB').save(efx_dir / 'palettes/palette.png')

            # Indexed R8 page with a 6x6 flame shape, a 6x6 smoke puff, and a 3x3 shell
            idx_page = np.zeros((32, 32), dtype=np.uint8)
            idx_page[2:8, 2:8] = 1
            idx_page[2:8, 12:18] = 2
            idx_page[14:17, 2:5] = 1
            Image.fromarray(idx_page, 'L').save(efx_dir / 'effects-0.png')

            effects_json = {
                'version': 1,
                'theaters': ['temperate', 'snow'],
                'palettes': {'anim': 'palettes/anim.png', 'palette': 'palettes/palette.png'},
                'paletteSources': {},
                'spriteAtlases': [{'file': 'effects-0.png', 'width': 32, 'height': 32}],
                'sprites': {
                    'anim:FIRE01': {
                        'canvas': [16, 16],
                        'palette': 'anim',
                        'remap': False,
                        'frames': [
                            {'page': 0, 'rect': [2, 2, 6, 6], 'offset': [-3, -3]},
                            {'page': 0, 'rect': [0, 0, 0, 0], 'offset': [0, 0]},  # empty strobe frame
                            {'page': 0, 'rect': [2, 2, 6, 6], 'offset': [-3, -3]},  # identical repeat frame
                        ],
                    },
                    'anim:SGRYSMK1': {
                        'canvas': [16, 16],
                        'palette': 'anim',
                        'remap': False,
                        'frames': [
                            {'page': 0, 'rect': [12, 2, 6, 6], 'offset': [-3, -3]},
                        ],
                    },
                    'anim:PARACH': {
                        'canvas': [16, 16],
                        'palette': 'unit',
                        'remap': True,
                        'frames': [{'page': 0, 'rect': [2, 2, 6, 6], 'offset': [-3, -3]}],
                    },
                    'bullet:CANNON': {
                        'canvas': [8, 8],
                        'palette': 'palette',
                        'remap': False,
                        'frames': [{'page': 0, 'rect': [2, 14, 3, 3], 'offset': [-1, -1]}],
                    },
                    'bullet:DOGJUMP': {
                        'canvas': [8, 8],
                        'palette': 'unit',
                        'remap': True,
                        'frames': [{'page': 0, 'rect': [2, 14, 3, 3], 'offset': [-1, -1]}],
                    },
                },
                'anims': {
                    'FIRE01': {
                        'sprite': 'anim:FIRE01', 'palette': 'anim', 'start': 0, 'frameCount': 3,
                        'loopStart': 0, 'loopEnd': 3, 'loopCount': -1, 'rate': 450, 'normalized': False,
                        'rateFrames': 2, 'layer': 'ground', 'hotW': 6, 'visW': 6,
                    },
                    'INITFIRE': {
                        'sprite': 'anim:FIRE01', 'palette': 'anim', 'start': 0, 'frameCount': 3,
                        'loopStart': 0, 'loopEnd': 3, 'loopCount': 1, 'rate': 450, 'normalized': False,
                        'rateFrames': 2, 'layer': 'ground', 'hotW': 6, 'visW': 6,
                    },
                    'PARACH': {
                        'sprite': 'anim:PARACH', 'palette': 'unit', 'start': 0, 'frameCount': 1,
                        'loopStart': 0, 'loopEnd': 1, 'loopCount': 1, 'rate': 450, 'normalized': False,
                        'rateFrames': 2, 'layer': 'air', 'hotW': 6, 'visW': 6,
                    },
                },
                'particles': {
                    'SmallGreySmoke': {'sprite': 'anim:SGRYSMK1', 'palette': 'anim', 'translucency': 50},
                },
                'bullets': {
                    'CANNON': {'sprite': 'bullet:CANNON', 'palette': 'palette', 'frames': 1},
                    'DOGJUMP': {'sprite': 'bullet:DOGJUMP', 'palette': 'unit', 'frames': 1, 'rotates': True},
                },
            }
            (efx_dir / 'effects.json').write_text(json.dumps(effects_json), encoding='utf-8')

            report = efh.build_faithful_effects_hd(
                effects_dir=efx_dir,
                out_dir=out_dir,
                sr_runner=efh.make_bicubic_sr4x_runner(),
            )

            hd = json.loads((out_dir / 'effects-hd.json').read_text(encoding='utf-8'))
            self.assertEqual(hd['version'], 1)
            # Unit-remapped PARACH and DOGJUMP stay excluded so house colours remain intact
            self.assertNotIn('PARACH', hd['anims'])
            self.assertNotIn('DOGJUMP', hd['bullets'])
            # FIRE01 and INITFIRE share exact rects, scale=5, faithful=True, and empty strobe frame 1 stays None
            self.assertEqual(hd['anims']['FIRE01']['scale'], 5)
            self.assertTrue(hd['anims']['FIRE01']['faithful'])
            self.assertIsNone(hd['anims']['FIRE01']['frames'][1])
            self.assertEqual(hd['anims']['FIRE01']['frames'][0], hd['anims']['FIRE01']['frames'][2])
            self.assertEqual(hd['anims']['FIRE01']['frames'], hd['anims']['INITFIRE']['frames'])
            # Smoke particle and CANNON bullet are both present and separated onto opaque vs translucent pages
            self.assertIn('SmallGreySmoke', hd['particles'])
            self.assertIn('CANNON', hd['bullets'])
            self.assertNotEqual(
                hd['anims']['FIRE01']['frames'][0]['page'],
                hd['particles']['SmallGreySmoke']['frames'][0]['page'],
            )
            self.assertEqual(report['counts']['uniqueFramesPacked'], 3)


if __name__ == '__main__':
    unittest.main()
