"""astc_hdtc: mip levels follow WebGPU's sRGB mipmap generation; HDTC layout matches compressedTexture.ts."""
import os, struct, tempfile, unittest
from pathlib import Path
import numpy as np
from PIL import Image
import astc_hdtc as A


class AstcHdtcTests(unittest.TestCase):
    def test_next_level_averages_in_linear_light(self):
        rgb = np.zeros((2, 2, 3), np.float32); rgb[0, 0] = 255
        lin, alpha = A.next_level(A.srgb_to_linear(rgb), np.array([[255, 0], [255, 0]], np.float32))
        self.assertEqual(lin.shape, (1, 1, 3)); self.assertAlmostEqual(float(alpha[0, 0]), 127.5)
        self.assertEqual(int(A.linear_to_srgb(lin)[0, 0, 0]), 137)  # 0.25 linear, not 63 (sRGB average)

    def test_degenerate_axis(self):
        lin, alpha = A.next_level(np.ones((1, 4, 3), np.float32), np.ones((1, 4), np.float32))
        self.assertEqual(lin.shape, (1, 2, 3))

    @unittest.skipUnless(os.environ.get('ASTCIO'), 'set ASTCIO to a built tools/astcio (macOS)')
    def test_hdtc_layout_and_top_down_blocks(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d); a = np.zeros((16, 8, 4), np.uint8); a[:8] = [255, 0, 0, 255]; a[8:] = [0, 0, 255, 255]
            Image.fromarray(a).save(d / 'p.png'); A.write_hdtc(Path(os.environ['ASTCIO']), d / 'p.png', d / 'p.hdtc')
            b = (d / 'p.hdtc').read_bytes(); magic, ver, w, h, levels = struct.unpack('<5I', b[:20])
            self.assertEqual((magic, ver, w, h, levels), (A.MAGIC, 1, 8, 16, 5))
            self.assertEqual(struct.unpack('<I', b[20:24])[0], 2 * 4 * 16)
            # First block of level 0 is the TOP-left one: a red void-extent block (R16 = 0xffff, B16 = 0).
            first = b[24:40]; self.assertEqual(first[8:10], b'\xff\xff'); self.assertEqual(first[12:14], b'\x00\x00')


if __name__ == '__main__':
    unittest.main()
