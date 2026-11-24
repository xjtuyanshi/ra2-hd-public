"""memory_farm: padding keeps every plane's texels and refs consistent; the policy gate; links never write the base."""
import json, os, tempfile, unittest
from pathlib import Path
import numpy as np
from PIL import Image
import memory_farm as M


def farm(tmp: Path) -> Path:
    base = tmp / 'base'; lib = base / '_library' / 'temperate'; lib.mkdir(parents=True)
    rng = np.random.default_rng(1)
    idx = rng.integers(1, 255, (6, 10), dtype=np.uint8)            # native 10x6 at 5x: 50x30 (30 % 4 != 0)
    Image.fromarray(idx).save(lib / 'p.png')
    Image.fromarray(rng.integers(0, 255, (30, 50, 4), dtype=np.uint8)).save(lib / 'p@5x.png')
    Image.fromarray(rng.integers(0, 255, (30, 50), dtype=np.uint8)).save(lib / 'p@5x-remap.png')
    Image.fromarray(rng.integers(0, 255, (12, 20, 4), dtype=np.uint8)).save(lib / 'p-normals.png')
    Image.fromarray(rng.integers(0, 255, (6, 10, 4), dtype=np.uint8)).save(lib / 'w.png')
    L = {'spriteAtlases': [{'file': 'p.png', 'width': 10, 'height': 6}],
         'spriteAtlasesHd': [{'file': 'p@5x.png', 'remap': 'p@5x-remap.png', 'scale': 5, 'width': 50, 'height': 30}],
         'sprites': {'building:A': {'frames': [{'page': 0, 'rect': [1, 1, 8, 4], 'offset': [0, 0]}]}},
         'types': {'A': {'kind': 'building', 'sprite': 'building:A', 'atlasPages': [0]}}}
    (lib / 'library.json').write_text(json.dumps(L))
    (lib / 'normals.json').write_text(json.dumps({'version': 1, 'pages': {'0': {'file': 'p-normals.png', 'atlas': 'p@5x.png', 'width': 50, 'height': 30, 'scale': 5, 'materialWidth': 20, 'materialHeight': 12, 'frames': 1}}}))
    (lib / 'windows.json').write_text(json.dumps({'version': 1, 'pages': {'0': 'w.png'}, 'frames': {}}))
    return base


class MemoryFarmTests(unittest.TestCase):
    def test_pad_page_keeps_texels_and_refs(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d); base = farm(tmp); out = tmp / 'out'; out.mkdir()
            store = M.Store(tmp / 'store', Path('/nonexistent'))
            for item in base.iterdir(): (out / item.name).symlink_to(os.path.realpath(item))
            lib = M.realise(out, '_library/temperate')
            self.assertTrue((out / '_library').is_dir() and not (out / '_library').is_symlink())
            L = json.loads((lib / 'library.json').read_text()); N = json.loads((lib / 'normals.json').read_text()); W = json.loads((lib / 'windows.json').read_text())
            M.pad_page(lib, L, N, W, 0, store)
            nat, hd, mat = L['spriteAtlases'][0], L['spriteAtlasesHd'][0], N['pages']['0']
            self.assertEqual((nat['width'], nat['height'], hd['width'], hd['height']), (12, 8, 60, 40))
            self.assertEqual((mat['materialWidth'], mat['materialHeight'], mat['width'], mat['atlas']), (24, 16, 60, hd['file']))
            for new, old, size in ((nat['file'], 'p.png', (12, 8)), (hd['file'], 'p@5x.png', (60, 40)), (hd['remap'], 'p@5x-remap.png', (60, 40)),
                                   (mat['file'], 'p-normals.png', (24, 16)), (W['pages']['0'], 'w.png', (12, 8))):
                a = np.asarray(Image.open(lib / new)); b = np.asarray(Image.open(base / '_library/temperate' / old))
                self.assertEqual(a.shape[1::-1], size)
                np.testing.assert_array_equal(a[:b.shape[0], :b.shape[1]], b)       # the source texels, in place
                self.assertFalse(a[b.shape[0]:].any() or a[:, b.shape[1]:].any())   # transparent padding only
            self.assertTrue(os.path.islink(lib / hd['file']))
            # The base farm is never written through.
            self.assertEqual(json.loads((base / '_library/temperate/library.json').read_text())['spriteAtlases'][0]['width'], 10)

    def test_policy_gate_and_block_multiple(self):
        p = M.Policy({'classes': {'x': {'enabled': True, 'gate': {'psnr_visible': 36, 'max_err_p999': 48}}, 'off': {'enabled': False}},
                      'default': {'enabled': False}})
        self.assertTrue(p.passes('x', {'psnr_visible': 37, 'err_p999': 40}))
        self.assertFalse(p.passes('x', {'psnr_visible': 35, 'err_p999': 40}))
        self.assertFalse(p.passes('x', {'psnr_visible': 37, 'err_p999': 60}))
        self.assertFalse(p.passes('off', {'psnr_visible': 99})); self.assertFalse(p.passes('other', {}))
        self.assertEqual([M.block_multiple(s) for s in (1, 2, 4, 5)], [4, 2, 1, 4])

    def test_page_classes_exclude_cell_art(self):
        L = {'spriteAtlasesHd': [{'scale': 5}, {'scale': 2}],
             'sprites': {'building:A': {'frames': [{'page': 0, 'rect': [0, 0, 4, 4]}]}, 'overlay:GEM': {'frames': [{'page': 1, 'rect': [0, 0, 2, 2]}]},
                         'building:B': {'frames': [{'page': 1, 'rect': [0, 0, 9, 9]}]}},
             'types': {'A': {'kind': 'building', 'sprite': 'building:A'}, 'B': {'kind': 'building', 'sprite': 'building:B'}}}
        self.assertEqual(M.page_classes(L), {0: 'library 5x building', 1: 'cell art'})

    def test_split_cell_frames_moves_them_exactly(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d); base = farm(tmp); lib = base / '_library/temperate'
            L = json.loads((lib / 'library.json').read_text()); N = json.loads((lib / 'normals.json').read_text()); W = json.loads((lib / 'windows.json').read_text())
            # Pad first (16x8 native = 80x40 at 5x) so a 2x2 overlay frame at (12, 4) fits beside the building art.
            store = M.Store(tmp / 'store', Path('/nonexistent')); M.pad_page(lib, L, N, W, 0, store)
            L['sprites']['overlay:GEM'] = {'frames': [{'page': 0, 'rect': [9, 5, 2, 2], 'offset': [0, 0]}]}
            L['types']['A']['atlasPages'] = [0, 7]   # 7: an explicit extra dependency, kept
            src = {k: np.asarray(Image.open(lib / f)) for k, f in (('i', L['spriteAtlases'][0]['file']), ('c', L['spriteAtlasesHd'][0]['file']),
                                                                    ('m', N['pages']['0']['file']), ('w', W['pages']['0']))}
            rec = {}
            moved = M.split_cell_frames(lib, L, N, W, rec)
            self.assertEqual([m['from_pages'] for m in moved], [[0]])
            f = L['sprites']['overlay:GEM']['frames'][0]; p = f['page']; x, y, w, h = f['rect']
            self.assertEqual((p, w, h), (1, 2, 2)); self.assertEqual((x % 8, y % 8), (9 % 8, 5 % 8))
            self.assertEqual(L['sprites']['building:A']['frames'][0]['page'], 0)
            self.assertEqual(L['types']['A']['atlasPages'], [0, 7])
            self.assertNotIn('compressed', L['spriteAtlasesHd'][p])
            got = {k: np.asarray(Image.open(lib / f)) for k, f in (('i', L['spriteAtlases'][p]['file']), ('c', L['spriteAtlasesHd'][p]['file']),
                                                                    ('m', N['pages'][str(p)]['file']), ('w', W['pages'][str(p)]))}
            for k, sc in (('i', 1), ('c', 5), ('m', 2), ('w', 1)):
                np.testing.assert_array_equal(got[k][y * sc:(y + h) * sc, x * sc:(x + w) * sc], src[k][5 * sc:7 * sc, 9 * sc:11 * sc])
            self.assertEqual(N['pages'][str(p)]['atlas'], L['spriteAtlasesHd'][p]['file'])
            self.assertEqual(M.page_classes(L), {0: 'library 5x building', 1: 'cell art'})

    def test_grey_mask_codes_the_png_decision_exactly(self):
        import bc4, struct
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d); rng = np.random.default_rng(5)
            rgba = rng.integers(0, 255, (16, 24, 4), dtype=np.uint8)
            rgba[:8, :, 1] = rgba[:8, :, 0]; rgba[:8, :, 2] = rgba[:8, :, 0]   # exact greys in the top half
            Image.fromarray(rgba).save(tmp / 'c.png')
            store = M.Store(tmp / 'store', Path('/nonexistent'))
            out, fig = store.grey_mask(tmp / 'c.png', 'test')
            self.assertEqual((fig['err_max'], fig['zero_flips']), (0, 0))
            b = out.read_bytes(); n = struct.unpack('<I', b[20:24])[0]
            dec = bc4.from_blocks(bc4.decode_blocks(np.frombuffer(b[24:24 + n], np.uint8).reshape(-1, 8)), 16, 24)
            s = rgba[..., :3].astype(int)
            np.testing.assert_array_equal(dec > 0, (s[..., 0] != s[..., 1]) | (s[..., 1] != s[..., 2]))

    @unittest.skipUnless(os.environ.get('ASTCIO'), 'set ASTCIO to a built tools/astcio (macOS)')
    def test_library_theatre_end_to_end(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d); base = farm(tmp); out = tmp / 'out'; out.mkdir()
            for item in base.iterdir(): (out / item.name).symlink_to(os.path.realpath(item))
            store = M.Store(tmp / 'store', Path(os.environ['ASTCIO'])); rec = {}
            M.library_theatre(base, out, 'temperate', store, M.Policy({'default': {'enabled': True, 'gate': {}}}), 0, rec)
            L = json.loads((out / '_library/temperate/library.json').read_text())
            var = L['spriteAtlasesHd'][0]['compressed']['color'][0]
            self.assertEqual(var['format'], 'astc4x4'); self.assertTrue((out / '_library/temperate' / var['file']).exists())
            self.assertEqual(rec['library']['temperate']['padded_pages'], [0])


if __name__ == '__main__':
    unittest.main()
