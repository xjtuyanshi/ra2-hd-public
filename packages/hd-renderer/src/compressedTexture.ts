import {
  CompressedTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RED_RGTC1_Format,
  RGBA_BPTC_Format,
  RGBA_S3TC_DXT5_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_ASTC_6x6_Format,
  UnsignedByteType,
  type Texture,
} from 'three/webgpu';

/** Offline block payloads, explicitly advertised by a manifest; PNG remains authoritative fallback. */
export type { BlockFormat, CompressedSource } from '../../ra2-assets/src/texture';
import type { BlockFormat, CompressedSource } from '../../ra2-assets/src/texture';
const FORMATS = {
  bc7: [RGBA_BPTC_Format, 4, 16],
  bc4: [RED_RGTC1_Format, 4, 8],
  bc3: [RGBA_S3TC_DXT5_Format, 4, 16],
  astc4x4: [RGBA_ASTC_4x4_Format, 4, 16],
  astc6x6: [RGBA_ASTC_6x6_Format, 6, 16],
} as const;

/** Probe the initialized rendering device, never a second adapter that may select different hardware. */
export function supportedBlockFormats(backend: unknown): BlockFormat[] {
  const b = backend as {
    device?: { features?: { has(s: string): boolean } };
    gl?: { getExtension(s: string): unknown };
  };
  if (b?.device?.features)
    return [
      ...(b.device.features.has('texture-compression-bc') ? (['bc7', 'bc4', 'bc3'] as const) : []),
      ...(b.device.features.has('texture-compression-astc') ? (['astc4x4', 'astc6x6'] as const) : []),
    ];
  const gl = b?.gl;
  if (!gl) return [];
  return [
    ...(gl.getExtension('EXT_texture_compression_bptc') ? (['bc7'] as const) : []),
    ...(gl.getExtension('EXT_texture_compression_rgtc') ? (['bc4'] as const) : []),
    ...(gl.getExtension('WEBGL_compressed_texture_s3tc') ? (['bc3'] as const) : []),
    ...(gl.getExtension('WEBGL_compressed_texture_astc') ? (['astc4x4', 'astc6x6'] as const) : []),
  ];
}

/** HDTC v1: magic, version, width, height, levels (five LE u32), then length-prefixed mip blocks. */
export function parseBlockTexture(
  bytes: ArrayBuffer,
  format: BlockFormat,
  colorSpace: Texture['colorSpace'] = NoColorSpace,
): CompressedTexture {
  const info = FORMATS[format];
  const data = new DataView(bytes);
  if (!info || bytes.byteLength < 20 || data.getUint32(0, true) !== 0x43544448 || data.getUint32(4, true) !== 1)
    throw new Error('invalid HDTC header');
  const width = data.getUint32(8, true),
    height = data.getUint32(12, true),
    levels = data.getUint32(16, true);
  const [, block, blockBytes] = info;
  if (
    !width ||
    !height ||
    width > 16384 ||
    height > 16384 ||
    width % block ||
    height % block ||
    levels !== 1 + Math.floor(Math.log2(Math.max(width, height)))
  )
    throw new Error('invalid HDTC dimensions or incomplete mip chain');
  const mipmaps = [];
  let offset = 20;
  for (let level = 0; level < levels; level++) {
    const w = Math.max(1, width >> level),
      h = Math.max(1, height >> level);
    const length = Math.ceil(w / block) * Math.ceil(h / block) * blockBytes;
    if (
      offset + 4 > bytes.byteLength ||
      data.getUint32(offset, true) !== length ||
      offset + 4 + length > bytes.byteLength
    )
      throw new Error('invalid HDTC mip payload');
    offset += 4;
    mipmaps.push({ data: new Uint8Array(bytes, offset, length), width: w, height: h });
    offset += length;
  }
  if (offset !== bytes.byteLength) throw new Error('trailing HDTC data');
  const texture = new CompressedTexture(mipmaps, width, height, info[0], UnsignedByteType);
  texture.colorSpace = colorSpace;
  texture.flipY = false;
  texture.premultiplyAlpha = false;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  // Block bytes stay available for device/context recreation; they are much smaller than decoded PNGs.
  return texture;
}

/** Unsupported or failed variants never suppress the original file. Order is BC7/BC4, ASTC, then prototype BC3. */
export async function loadBlockVariant(
  base: string,
  variants: readonly CompressedSource[] | undefined,
  supported: readonly BlockFormat[],
  colorSpace: Texture['colorSpace'],
  size?: readonly number[],
  signal?: AbortSignal,
): Promise<CompressedTexture | null> {
  for (const format of ['bc7', 'bc4', 'astc4x4', 'astc6x6', 'bc3'] as const) {
    if (!supported.includes(format)) continue;
    for (const source of variants ?? []) {
      if (source.format !== format) continue;
      try {
        if (!/^[\w@./-]+$/.test(source.file) || source.file.split('/').includes('..') || source.file.startsWith('/'))
          throw new Error('unsafe compressed file path');
        const response = await fetch(`${base}/${source.file}`, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const texture = parseBlockTexture(await response.arrayBuffer(), format, colorSpace);
        if (size && (texture.image.width !== size[0] || texture.image.height !== size[1])) {
          texture.dispose();
          throw new Error('compressed dimensions differ from manifest');
        }
        return texture;
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`${base}/${source.file}: compressed variant failed; keeping PNG fallback`, error);
      }
    }
  }
  return null;
}
