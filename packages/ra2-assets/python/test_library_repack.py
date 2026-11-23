"""Synthetic exact-pixel transfer, dependency and source preservation checks."""
import json
import tempfile
import unittest
from pathlib import Path
import numpy as np
from PIL import Image
from library_repack import repack, copy_tree_links, aligned_pack, rules_sides, bundle_small, MIP_ALIGN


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

    def test_moved_frames_keep_their_mip_phase(self):
        rects=[(3,5,10,7),(17,2,30,4),(0,0,1,1),(41,9,6,12),(100,61,9,9)]
        places,pages=aligned_pack(rects,4,64)
        for (sx,sy,w,h),(page,x,y) in zip(rects,places):
            assert (x-sx)%MIP_ALIGN==0 and (y-sy)%MIP_ALIGN==0
            assert x>=4 and y>=4 and x+w+4<=pages[page][0] and y+h+4<=pages[page][1]
        assert all(w%MIP_ALIGN==0 and h%MIP_ALIGN==0 for w,h in pages)
        # Gutters stay free: no two padded boxes on one page overlap.
        boxes=[(p,x-4,y-4,x+r[2]+4,y+r[3]+4) for r,(p,x,y) in zip(rects,places)]
        for i,a in enumerate(boxes):
            for b in boxes[i+1:]:
                assert a[0]!=b[0] or a[3]<=b[1] or b[3]<=a[1] or a[4]<=b[2] or b[4]<=a[2]
        with self.assertRaisesRegex(ValueError,'multiple'):
            aligned_pack(rects,4,60)

    def test_compaction_keeps_one_page_per_sparse_page_exactly(self):
        # A sparse page (two small frames on a 64x64 page) becomes ONE tight page with both types on it, pixel-exact
        # and in mip phase; a well-filled page is left as it is.
        with tempfile.TemporaryDirectory() as directory:
            tmp=Path(directory); source=tmp/'src'; source.mkdir()
            pixels=(np.arange(64*64,dtype=np.uint32)%251+1).astype(np.uint8).reshape(64,64)
            Image.fromarray(pixels).save(source/'indexed.png')
            rgba=np.stack([pixels]*4,axis=2)
            Image.fromarray(np.repeat(np.repeat(rgba,2,0),2,1)).save(source/'hd.png')
            Image.fromarray(np.repeat(np.repeat(pixels,2,0),2,1)).save(source/'paint.png')
            Image.fromarray(pixels[:8,:8]).save(source/'full.png')
            Image.fromarray(np.repeat(np.repeat(rgba[:8,:8],2,0),2,1)).save(source/'fullhd.png')
            Image.fromarray(np.repeat(np.repeat(pixels[:8,:8],2,0),2,1)).save(source/'fullpaint.png')
            library={'spriteAtlases':[{'file':'indexed.png','width':64,'height':64},{'file':'full.png','width':8,'height':8}],
                     'spriteAtlasesHd':[{'file':'hd.png','remap':'paint.png','scale':2,'width':128,'height':128,'compressed':{'color':[{'file':'hd.astc4x4.hdtc','format':'astc4x4'}]}},{'file':'fullhd.png','remap':'fullpaint.png','scale':2,'width':16,'height':16}],
                     'sprites':{'building:A':{'frames':[{'page':0,'rect':[3,5,6,4],'offset':[-9,12]}]},
                                'building:B':{'frames':[{'page':0,'rect':[40,41,5,7],'offset':[1,2]}]},
                                'building:C':{'frames':[{'page':1,'rect':[0,0,8,8],'offset':[0,0]}]}},
                     'types':{'A':{'sprite':'building:A','atlasPages':[0]},'B':{'sprite':'building:B','atlasPages':[0]},'C':{'sprite':'building:C','atlasPages':[1]}}}
            (source/'library.json').write_text(json.dumps(library))
            dest=tmp/'out'; copy_tree_links(source,dest)
            receipt=repack(source,dest,64,compact_below=0.8)
            got=json.loads((dest/'library.json').read_text())
            a,b,c=(got['types'][t]['atlasPages'] for t in 'ABC')
            assert a==b and len(a)==1 and a[0]>=2 and c==[1]
            page=got['spriteAtlases'][a[0]]
            assert 'compressed' not in got['spriteAtlasesHd'][a[0]]  # the old page's variant does not fit the new page
            assert page['width']*page['height']<64*64 and page['width']%MIP_ALIGN==0 and page['height']%MIP_ALIGN==0
            out=np.asarray(Image.open(dest/page['file'])); hd=np.asarray(Image.open(dest/got['spriteAtlasesHd'][a[0]]['file']))
            for sid,(sx,sy,w,h) in (('building:A',(3,5,6,4)),('building:B',(40,41,5,7))):
                f=got['sprites'][sid]['frames'][0]; x,y=f['rect'][:2]
                assert f['rect'][2:]==[w,h] and x%MIP_ALIGN==sx%MIP_ALIGN and y%MIP_ALIGN==sy%MIP_ALIGN
                assert np.array_equal(out[y:y+h,x:x+w],pixels[sy:sy+h,sx:sx+w])
                assert np.array_equal(hd[2*y:2*(y+h),2*x:2*(x+w)],np.repeat(np.repeat(rgba[sy:sy+h,sx:sx+w],2,0),2,1))
            assert got['sprites']['building:C']==library['sprites']['building:C']

    def test_sides_from_rules_owners(self):
        rules='[Countries]\n1=Americans\n2=Russians\n[Americans]\nSide=GDI\n[Russians]\nSide=Nod ; comment\n[E1]\nOwner=Americans\n[E2]\nOwner=Russians\n[NAPOWR]\nOwner=Russians,Americans\n[CAHUT]\nOwner=\n'
        assert rules_sides(rules)=={'E1':'GDI','E2':'Nod','NAPOWR':'GDI+Nod','CAHUT':''}
        # The caller's order decides which small families share a bundle.
        fams=[(name,[('s','frames',0,(0,0,20,20))]) for name in ('A','B','C','D')]
        order={'A':0,'C':0,'B':1,'D':1}
        bundles=bundle_small(sorted(fams,key=lambda f:(order[f[0]],f[0])),10_000,48)
        assert [b[0] for b in bundles]==['bundle:A+1','bundle:B+1']


if __name__ == '__main__':
    unittest.main()
