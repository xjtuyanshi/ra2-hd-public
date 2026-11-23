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
