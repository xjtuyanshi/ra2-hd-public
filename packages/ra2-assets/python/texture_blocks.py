"""Offline BC3/BC4 prototype using installed Pillow's BC3/BC5 encoders.

BC7 and ASTC require a separately supplied encoder (none is downloaded here).
A BC5 block is two independent BC4 blocks: retain its first eight bytes for R.
Writes explicit full mip chains in the renderer's HDTC v1 container.
"""
import argparse
import io
import json
from pathlib import Path
import struct
import numpy as np
from PIL import Image


def encode_level(image, format):
    stream=io.BytesIO()
    if format=='bc3': image.convert('RGBA').save(stream,format='DDS',pixel_format='DXT5');return stream.getvalue()[128:]
    image=Image.merge('RGB',(image.convert('RGB').getchannel('R'),)*3)
    image.save(stream,format='DDS',pixel_format='BC5')
    blocks=np.frombuffer(stream.getvalue()[148:],np.uint8).reshape(-1,16)
    return blocks[:,:8].copy().tobytes()


def downsample(image, srgb):
    """Match straight-alpha GPU linear sampling at mip texel centres (no alpha premultiplication)."""
    data=np.asarray(image.convert('RGBA'),dtype=np.float32)/255
    if srgb: data[...,:3]=np.where(data[...,:3]<=0.04045,data[...,:3]/12.92,((data[...,:3]+0.055)/1.055)**2.4)
    h,w=data.shape[:2];nh,nw=max(1,h//2),max(1,w//2)
    xs=(np.arange(nw)+.5)*w/nw-.5;ys=(np.arange(nh)+.5)*h/nh-.5
    x0=np.floor(xs).astype(int);y0=np.floor(ys).astype(int);fx=(xs-x0)[None,:,None];fy=(ys-y0)[:,None,None]
    x1=np.minimum(x0+1,w-1);y1=np.minimum(y0+1,h-1)
    out=(data[y0[:,None],x0[None,:]]*(1-fx)+data[y0[:,None],x1[None,:]]*fx)*(1-fy)+(data[y1[:,None],x0[None,:]]*(1-fx)+data[y1[:,None],x1[None,:]]*fx)*fy
    if srgb: out[...,:3]=np.where(out[...,:3]<=.0031308,out[...,:3]*12.92,1.055*np.maximum(out[...,:3],0)**(1/2.4)-.055)
    return Image.fromarray(np.clip(np.rint(out*255),0,255).astype('uint8'),'RGBA')


def transcode(source, output, format, srgb=False):
    with Image.open(source) as raw: image=raw.convert('RGBA')
    width,height=image.size
    if width%4 or height%4: raise ValueError('WebGPU base dimensions must be multiples of four')
    levels=1+int(np.floor(np.log2(max(width,height))))
    with output.open('xb') as f:
        f.write(struct.pack('<5I',0x43544448,1,width,height,levels))
        for level in range(levels):
            blocks=encode_level(image,format)
            expected=((image.width+3)//4)*((image.height+3)//4)*(8 if format=='bc4' else 16)
            if len(blocks)!=expected: raise ValueError('encoder block size mismatch')
            f.write(struct.pack('<I',len(blocks)));f.write(blocks)
            if level+1<levels:image=downsample(image,srgb)
    return {'format':format,'width':width,'height':height,'levels':levels,'bytes':output.stat().st_size}


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('source',type=Path);p.add_argument('out',type=Path);p.add_argument('--format',choices=['bc3','bc4'],required=True);p.add_argument('--srgb',action='store_true');a=p.parse_args()
    print(json.dumps(transcode(a.source,a.out,a.format,a.srgb)))
if __name__=='__main__':main()
