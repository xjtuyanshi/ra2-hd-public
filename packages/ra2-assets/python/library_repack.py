"""Losslessly regroup a prepared library into type-family pages in a NEW overlay farm.

Existing inputs are read-only. Native offsets, palettes, frame order, HD density,
paint grading and compatible material/window masks are retained. Exact source
rect aliases share one destination rect. No image synthesis or resizing occurs.
"""
from __future__ import annotations
import argparse
from collections import defaultdict
import copy
import hashlib
import json
from pathlib import Path
import time
from PIL import Image
from sprite_hd_pages import shelf_pack


def sprite_ids(spec):
    yield spec.get('sprite')
    yield spec.get('deployingAnim')
    building = spec.get('building', {})
    yield building.get('bib')
    yield building.get('buildup')
    for layer in building.get('layers', []):
        yield layer.get('sprite')
        yield layer.get('damagedSprite')


def copy_tree_links(source, target):
    """Real directories bound writes; every inherited file is an absolute symlink."""
    target.mkdir()
    for item in source.iterdir():
        if item.is_dir():
            copy_tree_links(item, target / item.name)
        else:
            (target / item.name).symlink_to(item.absolute())


def write_new(path, data):
    # A fresh farm may inherit a metadata symlink; replacing it must never follow it.
    if path.is_symlink():
        path.unlink()
    with path.open('xb') as out:
        out.write(data)


def bundle_small(families, bundle_below, max_side, gutter=4):
    """Merge the small type families of one source page into shared pages.

    A family is one type's art from one source page, so a scene with many small types (ore and gem overlays, smudges,
    fences, small civilian objects) otherwise needs one page, and one draw per pass, for each of them. Families whose
    packed area is below `bundle_below` native pixels are packed together, in name order, into bundles of at most
    about four fifths of a page; larger families keep pages of their own. 0 keeps every family separate.
    """
    if not bundle_below:
        return families
    large, bundles, current, current_area = [], [], [], 0
    cap = max_side * max_side * 4 // 5
    for family, records in families:
        area = sum((r[2] + gutter * 2) * (r[3] + gutter * 2) for r in dict.fromkeys(record[3] for record in records))
        if area >= bundle_below:
            large.append((family, records))
            continue
        if current and current_area + area > cap:
            bundles.append(current); current, current_area = [], 0
        current.append((family, records)); current_area += area
    if current:
        bundles.append(current)
    merged = [(f'bundle:{bundle[0][0]}+{len(bundle) - 1}', [record for _, records in bundle for record in records]) for bundle in bundles]
    return large + merged


def repack(source, output, max_side=1024, bundle_below=0, keep_single_family=True):
    start = time.monotonic()
    library = json.loads((source / 'library.json').read_text())
    if not isinstance(library.get('spriteAtlasesHd'), list) or len(library['spriteAtlasesHd']) != len(library['spriteAtlases']):
        raise ValueError('prepared library needs inline HD references, one per indexed page')
    before = copy.deepcopy(library)
    normals_path, windows_path = source / 'normals.json', source / 'windows.json'
    normals = json.loads(normals_path.read_text()) if normals_path.exists() else {'version': 1, 'pages': {}}
    windows = json.loads(windows_path.read_text()) if windows_path.exists() else None
    owners = defaultdict(list)
    for type_id, spec in sorted(library['types'].items()):
        for sid in sprite_ids(spec):
            if sid:
                owners[sid].append(type_id)
    groups = defaultdict(list)
    for sid, sprite in library['sprites'].items():
        family = min(owners[sid]) if owners[sid] else sid
        for field in ('frames', 'shadows'):
            for index, frame in enumerate(sprite.get(field, [])):
                if frame['rect'][2] and frame['rect'][3]:
                    groups[(frame.get('page', 0), family)].append((sid, field, index, tuple(frame['rect'])))
    source_groups = defaultdict(list)
    for (page, family), records in groups.items():
        source_groups[page].append((family, records))
    ledger = []
    page_meta = []
    kept_pages = []
    aliases = 0
    for old_page, families in sorted(source_groups.items()):
        # A page that already holds one type family is as residency-efficient as it can be: its frames and files stay
        # exactly as they are. Moving them would only shift their texels against the page's mip grid (an odd-density
        # page, minified on screen, then shows different edge texels than the source did).
        if keep_single_family and len(families) == 1:
            kept_pages.append(old_page)
            continue
        native_ref = library['spriteAtlases'][old_page]
        hd_ref = library.get('spriteAtlasesHd', [])[old_page] if old_page < len(library.get('spriteAtlasesHd', [])) else None
        mat_ref = normals['pages'].get(str(old_page))
        # Mirror LiveLibrary's compatibility check: invalid normals were not used before.
        valid_mat = mat_ref and hd_ref and all(mat_ref[k] == hd_ref[v] for k, v in [('atlas', 'file'), ('width', 'width'), ('height', 'height'), ('scale', 'scale')])
        planes = [('indexed', native_ref['file'], 1)]
        if hd_ref:
            scale = hd_ref['scale']
            planes += [('colour', hd_ref['file'], scale), ('paint', hd_ref['remap'], scale)]
        if valid_mat:
            material_scale = mat_ref['materialWidth'] // native_ref['width']
            if material_scale < 1 or (mat_ref['materialWidth'], mat_ref['materialHeight']) != (native_ref['width'] * material_scale, native_ref['height'] * material_scale):
                raise ValueError('material density must be an integer; no resampling allowed')
            planes.append(('material', mat_ref['file'], material_scale))
        win = windows and windows.get('pages', {}).get(str(old_page))
        if win:
            with Image.open(source / win) as im:
                if im.width % native_ref['width'] or im.height % native_ref['height']:
                    raise ValueError('noninteger window density')
                ws = im.width // native_ref['width']
                if im.height != native_ref['height'] * ws:
                    raise ValueError('inconsistent window density')
            planes.append(('windows', win, ws))
        images = {}
        try:
            for key, file, scale in planes:
                im = Image.open(source / file); im.load(); images[key] = im
                if im.size != (native_ref['width'] * scale, native_ref['height'] * scale):
                    raise ValueError(f'{file}: invalid page dimensions')
            for family, records in bundle_small(sorted(families), bundle_below, max_side):
                rects = list(dict.fromkeys(record[3] for record in records))
                aliases += len(records) - len(rects)
                # Four native pixels reproduce bilinear neighborhoods and the first mip levels.
                # The transfer includes the old gutters rather than inventing edge colours.
                gutter = 4
                sizes = [(r[2]+gutter*2, r[3]+gutter*2) for r in rects]
                placements, sizes_out = shelf_pack(sizes, 0, max_side)
                indices = []
                for local_page, size_out in enumerate(sizes_out):
                    page = len(library['spriteAtlases']); indices.append(page)
                    files = {}
                    for key, file, scale in planes:
                        src = images[key]
                        canvas = Image.new(src.mode, (size_out[0]*scale, size_out[1]*scale))
                        if src.mode == 'P':
                            canvas.putpalette(src.getpalette())
                        for rect, (p, px, py) in zip(rects, placements):
                            if p != local_page:
                                continue
                            x, y, w, h = rect
                            crop = src.crop(((x-gutter)*scale, (y-gutter)*scale, (x+w+gutter)*scale, (y+h+gutter)*scale))
                            canvas.paste(crop, (px*scale, py*scale))
                            # Verify exact sampled body bytes, separately from the copied gutters.
                            dst = canvas.crop(((px+gutter)*scale, (py+gutter)*scale, (px+gutter+w)*scale, (py+gutter+h)*scale))
                            if dst.tobytes() != src.crop((x*scale,y*scale,(x+w)*scale,(y+h)*scale)).tobytes():
                                raise AssertionError('non-lossless crop transfer')
                        name = f'memory-{page}-{key}.png'
                        with (output / name).open('xb') as f:
                            canvas.save(f, format='PNG', compress_level=1)
                        files[key] = name
                    library['spriteAtlases'].append({'file': files['indexed'], 'width': size_out[0], 'height': size_out[1]})
                    hd = {**hd_ref, 'file': files['colour'], 'remap': files['paint'], 'width': size_out[0]*hd_ref['scale'], 'height': size_out[1]*hd_ref['scale']} if hd_ref else None
                    library.setdefault('spriteAtlasesHd', []).append(hd)
                    if valid_mat:
                        normals['pages'][str(page)] = {**mat_ref, 'file': files['material'], 'atlas': files['colour'], 'width': hd['width'], 'height': hd['height'], 'materialWidth': size_out[0]*material_scale, 'materialHeight': size_out[1]*material_scale}
                    if win:
                        windows['pages'][str(page)] = files['windows']
                    page_meta.append({'page': page, 'source': old_page, 'family': family, 'size': size_out, 'scale': hd_ref['scale'] if hd_ref else 0})
                dests = {r:(indices[p],px+gutter,py+gutter) for r,(p,px,py) in zip(rects,placements)}
                for sid, field, index, rect in records:
                    p,x,y = dests[rect]
                    frame=library['sprites'][sid][field][index]
                    frame['page']=p; frame['rect']=[x,y,rect[2],rect[3]]
                    ledger.append([sid,field,index,old_page,list(rect),p,x,y])
            print(f'page {old_page}: {len(families)} families', flush=True)
        finally:
            for im in images.values(): im.close()
    for spec in library['types'].values():
        pages=set()
        for sid in sprite_ids(spec):
            for field in ('frames','shadows'):
                for f in library['sprites'].get(sid,{}).get(field,[]):
                    if f['rect'][2] and f['rect'][3]: pages.add(f.get('page',0))
        # Preserve additional explicit dependencies that are not represented by a sprite.
        represented={f.get('page',0) for sid in sprite_ids(spec) for field in ('frames','shadows') for f in before['sprites'].get(sid,{}).get(field,[]) if f['rect'][2] and f['rect'][3]}
        pages.update(set(spec.get('atlasPages',[]))-represented)
        spec['atlasPages']=sorted(pages)
    write_new(output/'library.json',(json.dumps(library,separators=(',',':'))+'\n').encode())
    write_new(output/'normals.json',(json.dumps(normals,separators=(',',':'))+'\n').encode())
    if windows: write_new(output/'windows.json',(json.dumps(windows,separators=(',',':'))+'\n').encode())
    receipt={'seconds':time.monotonic()-start,'source_library_sha256':hashlib.sha256((source/'library.json').read_bytes()).hexdigest(),'source':str(source),'pages':page_meta,'kept_single_family_pages':kept_pages,'aliases_shared':aliases,'exact_transfers':len(ledger),'transfers':ledger}
    write_new(output/'memory-repack.json',(json.dumps(receipt,separators=(',',':'))+'\n').encode())
    return {k:v for k,v in receipt.items() if k not in ('transfers','pages','kept_single_family_pages')}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source',type=Path,required=True); p.add_argument('--out',type=Path,required=True)
    p.add_argument('--theaters',nargs='+',default=['newurban']);p.add_argument('--max-side',type=int,default=1024)
    p.add_argument('--bundle-below',type=int,default=0,help='native pixel area below which a type family shares pages with other small families of its source page (0: one family per page)')
    a=p.parse_args()
    source=a.source.absolute(); out=a.out.absolute()
    if out.exists() or out.is_symlink(): raise ValueError('output farm must be new')
    if source == out or source in out.parents or out in source.parents: raise ValueError('farms must be separate')
    if not 64 <= a.max_side <= 4096: raise ValueError('max-side must be 64..4096')
    for theater in a.theaters:
        if not theater.isalnum() or not (source/'_library'/theater/'library.json').is_file(): raise ValueError('invalid theater')
    out.mkdir()
    for child in source.iterdir():
        if child.name == '_library':
            (out/child.name).mkdir()
            for lib in child.iterdir():
                if lib.name in a.theaters:
                    (out/child.name/lib.name).mkdir()
                    for f in lib.iterdir(): (out/child.name/lib.name/f.name).symlink_to(f.absolute())
                else: (out/child.name/lib.name).symlink_to(lib.absolute())
        else: (out/child.name).symlink_to(child.absolute())
    result={theater:repack(source/'_library'/theater,out/'_library'/theater,a.max_side,a.bundle_below) for theater in a.theaters}
    print(json.dumps(result,indent=2))

if __name__ == '__main__': main()
