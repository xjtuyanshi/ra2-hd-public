"""bc4: block layout, exact flat/zero/full texels, bounded error, zero test kept, HDTC chain."""
import struct, tempfile, unittest
from pathlib import Path
import numpy as np
from PIL import Image
import bc4


class Bc4Tests(unittest.TestCase):
    def test_known_block_decodes_by_the_bc4_rule(self):
        # e0 = 200 > e1 = 60: index 0 -> 200, 1 -> 60, 2 -> (6*200 + 60) / 7 = 180, 7 -> (200 + 6*60) / 7 = 80.
        block = np.zeros((1, 8), np.uint8); block[0, :2] = (200, 60)
        bits = 0
        for t, i in enumerate([0, 1, 2, 7] + [0] * 12): bits |= i << (3 * t)
        block[0, 2:] = list(bits.to_bytes(6, 'little'))
        self.assertEqual(bc4.decode_blocks(block)[0, :4].tolist(), [200, 60, 180, 80])

    def test_round_trip_is_exact_for_flat_binary_and_keeps_zero(self):
        rng = np.random.default_rng(3)
        img = np.zeros((64, 64), np.uint8); img[8:40, 8:40] = 255; img[40:48] = 128
        soft = (np.clip(rng.normal(120, 60, (64, 64)), 0, 255)).astype(np.uint8); soft[rng.random((64, 64)) < 0.3] = 0
        for picture, exact in ((img, True), (soft, False)):
            data = bc4.encode_image(picture); dec = bc4.from_blocks(bc4.decode_blocks(data), 64, 64)
            self.assertTrue(((picture == 0) == (dec == 0)).all())          # the shader's zero test is unchanged
            err = np.abs(picture.astype(int) - dec)
            if exact: self.assertEqual(int(err.max()), 0)
            else: self.assertLessEqual(int(err.max()), 40)
            m = bc4.measure_level(picture, data)
            self.assertEqual(m['zero_flips'], 0); self.assertEqual(m['err_max'], int(err[picture > 0].max(initial=0)))

    def test_hdtc_holds_every_level(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d); Image.fromarray(np.full((8, 16), 77, np.uint8)).save(d / 'm.png')
            fig = bc4.write_hdtc(d / 'm.png', d / 'm.hdtc')
            b = (d / 'm.hdtc').read_bytes(); magic, ver, w, h, levels = struct.unpack('<5I', b[:20])
            self.assertEqual((w, h, levels), (16, 8, 5)); self.assertEqual(fig['err_max'], 0)
            sizes, off = [], 20
            for _ in range(levels):
                n = struct.unpack('<I', b[off:off + 4])[0]; sizes.append(n); off += 4 + n
            self.assertEqual(sizes, [8 * 8, 2 * 8, 1 * 8, 1 * 8, 1 * 8]); self.assertEqual(off, len(b))


if __name__ == '__main__':
    unittest.main()
