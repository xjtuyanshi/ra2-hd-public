"""Synthetic exact-pixel transfer, dependency and source preservation checks."""
import json
import tempfile
import unittest
from pathlib import Path
import numpy as np
from PIL import Image
from library_repack import repack, copy_tree_links


def _assert_repack(tmp_path, material_scale, bundle_below=0):
    source=tmp_path/'src'; source.mkdir()
    pixels=np.arange(16*16,dtype=np.uint8).reshape(16,16)
    Image.fromarray(pixels).save(source/'indexed.png')
    rgba=np.stack([pixels]*4,axis=2)
    Image.fromarray(np.repeat(np.repeat(rgba,2,0),2,1)).save(source/'hd.png')
    Image.fromarray(np.repeat(np.repeat(pixels,2,0),2,1)).save(source/'paint.png')
    Image.fromarray(np.repeat(np.repeat(rgba,material_scale,0),material_scale,1)).save(source/'normal.png')
    frame={'page':0,'rect':[2,2,3,4],'offset':[-9,12]}
    library={'spriteAtlases':[{'file':'indexed.png','width':16,'height':16}],
             'spriteAtlasesHd':[{'file':'hd.png','remap':'paint.png','scale':2,'width':32,'height':32}],
             'sprites':{'building:A':{'frames':[frame,frame.copy()]},'building:B':{'frames':[{'page':0,'rect':[8,8,4,3],'offset':[1,2]}]}},
             'types':{'A':{'sprite':'building:A','atlasPages':[0]},'B':{'sprite':'building:B','atlasPages':[0]}}}
    (source/'library.json').write_text(json.dumps(library))
    (source/'normals.json').write_text(json.dumps({'version':1,'pages':{'0':{'file':'normal.png','atlas':'hd.png','width':32,'height':32,'scale':2,'materialWidth':16*material_scale,'materialHeight':16*material_scale,'frames':3}}}))
    before={f.name:f.read_bytes() for f in source.iterdir()}
    dest=tmp_path/'out';copy_tree_links(source,dest)
    receipt=repack(source,dest,64,bundle_below)
    got=json.loads((dest/'library.json').read_text())
    a,b=got['types']['A']['atlasPages'],got['types']['B']['atlasPages']
    assert len(a)==len(b)==1 and 0 not in a+b
    # Small families bundled: both types depend on the one shared page; otherwise each has its own.
    assert (a==b) if bundle_below else (a!=b)
    frames=got['sprites']['building:A']['frames']
    assert frames[0]==frames[1] and frames[0]['offset']==[-9,12]
    assert receipt['aliases_shared']==1 and receipt['exact_transfers']==3
    x,y,w,h=frames[0]['rect']
    out=Image.open(dest/got['spriteAtlases'][a[0]]['file'])
    assert np.array_equal(np.asarray(out.crop((x,y,x+w,y+h))),pixels[2:6,2:5])
    material=json.loads((dest/'normals.json').read_text())['pages'][str(a[0])]
    assert material['materialWidth']==out.width*material_scale
    assert material['materialHeight']==out.height*material_scale
    material_image=Image.open(dest/material['file'])
    assert np.array_equal(np.asarray(material_image.crop((x*material_scale,y*material_scale,(x+w)*material_scale,(y+h)*material_scale))),np.repeat(np.repeat(rgba[2:6,2:5],material_scale,0),material_scale,1))
    assert before=={f.name:f.read_bytes() for f in source.iterdir()}



class LibraryRepackTests(unittest.TestCase):
    def test_aliases_masks_offsets_and_dependency_selection(self):
        with tempfile.TemporaryDirectory() as directory:
            _assert_repack(Path(directory), 1)

    def test_small_families_share_a_bundle_page_exactly(self):
        with tempfile.TemporaryDirectory() as directory:
            _assert_repack(Path(directory), 1, bundle_below=10_000)

    def test_single_family_page_is_left_in_place(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/'src'; source.mkdir()
            pixels=np.arange(64,dtype=np.uint8).reshape(8,8)
            Image.fromarray(pixels).save(source/'indexed.png')
            Image.fromarray(np.stack([np.repeat(np.repeat(pixels,5,0),5,1)]*4,axis=2)).save(source/'hd.png')
            Image.fromarray(np.repeat(np.repeat(pixels,5,0),5,1)).save(source/'paint.png')
            frame={'page':0,'rect':[1,1,3,3],'offset':[0,0]}
            library={'spriteAtlases':[{'file':'indexed.png','width':8,'height':8}],
                     'spriteAtlasesHd':[{'file':'hd.png','remap':'paint.png','scale':5,'width':40,'height':40}],
                     'sprites':{'building:A':{'frames':[frame]}},'types':{'A':{'sprite':'building:A','atlasPages':[0]}}}
            (source/'library.json').write_text(json.dumps(library))
            dest=Path(directory)/'out';copy_tree_links(source,dest)
            repack(source,dest,64)
            got=json.loads((dest/'library.json').read_text())
            assert got['sprites']==library['sprites'] and got['types']['A']['atlasPages']==[0]
            assert len(got['spriteAtlases'])==1 and not list(dest.glob('memory-*.png'))

    def test_rejects_misaligned_hd_reference_arrays_before_output(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/'source'; source.mkdir()
            output=Path(directory)/'output'; output.mkdir()
            (source/'library.json').write_text(json.dumps({'spriteAtlases':[{}],'spriteAtlasesHd':[]}))
            with self.assertRaisesRegex(ValueError, 'inline HD references'):
                repack(source,output)
            self.assertEqual(list(output.iterdir()),[])

    def test_higher_density_materials(self):
        with tempfile.TemporaryDirectory() as directory:
            _assert_repack(Path(directory), 2)


if __name__ == '__main__':
    unittest.main()
