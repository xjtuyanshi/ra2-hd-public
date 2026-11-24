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

/** How a loader samples the texture it asks for. */
export interface BlockTextureUse {
  /** Level 0 only is sampled: a level-0-only file is accepted (and preferred to nothing); no mip filter. */
  baseOnly?: boolean;
  /** The loader scales its UVs to the stored size: a variant padded to the block size (width/height) is accepted. */
  padded?: boolean;
}

/** HDTC v1: magic, version, width, height, levels (five LE u32), then length-prefixed mip blocks. */
export function parseBlockTexture(
  bytes: ArrayBuffer,
  format: BlockFormat,
  colorSpace: Texture['colorSpace'] = NoColorSpace,
  use: BlockTextureUse = {},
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
    (levels !== 1 + Math.floor(Math.log2(Math.max(width, height))) && !(use.baseOnly && levels === 1))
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
  texture.minFilter = levels === 1 ? LinearFilter : LinearMipmapLinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/** Where a released block texture's payload can be fetched again (refetchBlockPayload). */
interface BlockSourceRecord {
  url: string;
  format: BlockFormat;
  colorSpace: Texture['colorSpace'];
  use: BlockTextureUse;
  released: boolean;
}
const blockSources = new WeakMap<CompressedTexture, BlockSourceRecord>();

/**
 * After its upload a block texture keeps only the mip sizes, like a PNG page keeps only its dimensions (ra2/cache.ts
 * loadHdTexture): both backends have copied the payload when the renderer calls onUpdate. Measured on a 600-unit
 * XMP27T8 match with the play15j-m1 farm, the payloads still held were 1.2 GiB of library pages, the terrain map's
 * 158 MiB and most of the vehicle projections' buffers (mem5 round 2 profile). refetchBlockPayload brings a payload
 * back from its file when a texture has to be uploaded again.
 */
function releaseAfterUpload(texture: CompressedTexture, record: BlockSourceRecord): void {
  const release = () => {
    texture.mipmaps = texture.mipmaps.map(({ width, height }) => ({ data: new Uint8Array(0), width, height }));
    record.released = true;
    texture.onUpdate = null;
    texture.removeEventListener('dispose', release);
  };
  texture.addEventListener('dispose', release);
  texture.onUpdate = release;
}

/** Whether the texture's block payload was released after upload (see releaseAfterUpload). */
export function blockPayloadReleased(texture: Texture): boolean {
  return blockSources.get(texture as CompressedTexture)?.released === true;
}

/**
 * Fetch a released block texture's payload again from its variant file and mark the texture for upload (it releases
 * the bytes after that upload too). False when the texture was not loaded by loadBlockVariant, still holds its
 * payload, or the file no longer parses to the same sizes.
 */
export async function refetchBlockPayload(texture: Texture, signal?: AbortSignal): Promise<boolean> {
  const compressed = texture as CompressedTexture;
  const record = blockSources.get(compressed);
  if (!record?.released) return false;
  const response = await fetch(record.url, { signal });
  if (!response.ok) return false;
  const fresh = parseBlockTexture(await response.arrayBuffer(), record.format, record.colorSpace, record.use);
  const same =
    fresh.mipmaps.length === compressed.mipmaps.length &&
    fresh.mipmaps.every(
      (m, i) => m.width === compressed.mipmaps[i]!.width && m.height === compressed.mipmaps[i]!.height,
    );
  if (!same) return false;
  compressed.mipmaps = fresh.mipmaps;
  record.released = false;
  releaseAfterUpload(compressed, record);
  compressed.needsUpdate = true;
  return true;
}

/** Unsupported or failed variants never suppress the original file. Order is BC7/BC4, ASTC, then prototype BC3. */
export async function loadBlockVariant(
  base: string,
  variants: readonly CompressedSource[] | undefined,
  supported: readonly BlockFormat[],
  colorSpace: Texture['colorSpace'],
  size?: readonly number[],
  signal?: AbortSignal,
  use: BlockTextureUse = {},
): Promise<CompressedTexture | null> {
  for (const format of ['bc7', 'bc4', 'astc4x4', 'astc6x6', 'bc3'] as const) {
    if (!supported.includes(format)) continue;
    for (const source of variants ?? []) {
      if (source.format !== format) continue;
      // A variant this loader cannot sample as stored is skipped without a fetch (see CompressedSource).
      if (source.levels === 1 && !use.baseOnly) continue;
      if ((source.width !== undefined || source.height !== undefined) && !use.padded) continue;
      try {
        if (!/^[\w@./-]+$/.test(source.file) || source.file.split('/').includes('..') || source.file.startsWith('/'))
          throw new Error('unsafe compressed file path');
        const response = await fetch(`${base}/${source.file}`, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const texture = parseBlockTexture(await response.arrayBuffer(), format, colorSpace, use);
        const stored = size && [source.width ?? size[0], source.height ?? size[1]];
        if (
          stored &&
          (texture.image.width !== stored[0] ||
            texture.image.height !== stored[1] ||
            stored[0]! < size[0]! ||
            stored[1]! < size[1]! ||
            (source.levels === 1) !== (texture.mipmaps.length === 1))
        ) {
          texture.dispose();
          throw new Error('compressed dimensions differ from manifest');
        }
        const record: BlockSourceRecord = { url: `${base}/${source.file}`, format, colorSpace, use, released: false };
        blockSources.set(texture, record);
        releaseAfterUpload(texture, record);
        return texture;
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`${base}/${source.file}: compressed variant failed; keeping PNG fallback`, error);
      }
    }
  }
  return null;
}
