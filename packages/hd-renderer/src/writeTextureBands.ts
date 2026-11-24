/**
 * Large texture writes in bands (mem5 round 3). Chrome's WebGPU client copies every queue.writeTexture payload into
 * transfer memory shared with the GPU process; a block-compressed library page (up to 61 MiB at level 0) or the
 * terrain map's level 0 (124 MiB on XMP27T8) went over in one piece, and the transfer allocations the session kept grew
 * to that size (0.8 GiB measured in the GPU process and mapped again in the page, round 2 profile). Writing the same
 * bytes in bands of whole block rows changes nothing in the texture: each band names its own origin row and its offset
 * into the same source, with the same bytesPerRow.
 */
export const WRITE_BAND_BYTES = 8 * 1048576;

interface Extent {
  width?: number;
  height?: number;
  depthOrArrayLayers?: number;
  [index: number]: number;
}
interface Origin {
  x?: number;
  y?: number;
  z?: number;
  [index: number]: number;
}
interface Layout {
  offset?: number;
  bytesPerRow?: number;
  rowsPerImage?: number;
}
interface Destination {
  texture: { format: string };
  origin?: Origin;
  [key: string]: unknown;
}
type WriteTexture = (destination: Destination, data: BufferSource, layout: Layout, size: Extent) => void;

/** Block height of a texture format (4 for BC and ASTC 4x4, 6 for ASTC 6x6, 1 otherwise). */
export function formatBlockHeight(format: string): number {
  const astc = /^astc-(\d+)x(\d+)/.exec(format);
  if (astc) return Number(astc[2]);
  return /^(bc[1-7]|etc2|eac)/.test(format) ? 4 : 1;
}

/** The bands one write is split into: [originY offset, rows of texels, source offset, block rows]. */
export function writeBands(
  height: number,
  blockHeight: number,
  bytesPerRow: number,
  offset: number,
  maxBytes = WRITE_BAND_BYTES,
): { y: number; height: number; offset: number; blockRows: number }[] {
  const blockRows = Math.ceil(height / blockHeight);
  const per = Math.max(1, Math.floor(maxBytes / bytesPerRow));
  const bands = [];
  for (let row = 0; row < blockRows; row += per) {
    const n = Math.min(per, blockRows - row);
    bands.push({
      y: row * blockHeight,
      height: Math.min(n * blockHeight, height - row * blockHeight),
      offset: offset + row * bytesPerRow,
      blockRows: n,
    });
  }
  return bands;
}

/** Wrap a queue's writeTexture so 2D writes above maxBytes go in bands; returns the function that restores it. */
export function installBandedWriteTexture(
  queue: { writeTexture: WriteTexture },
  maxBytes = WRITE_BAND_BYTES,
): () => void {
  const original = queue.writeTexture;
  queue.writeTexture = function (destination, data, layout, size) {
    const bytes = (data as ArrayBufferView).byteLength ?? (data as ArrayBuffer).byteLength ?? 0;
    const width = size.width ?? size[0] ?? 1;
    const height = size.height ?? size[1] ?? 1;
    const depth = size.depthOrArrayLayers ?? size[2] ?? 1;
    const bytesPerRow = layout.bytesPerRow;
    if (bytes <= maxBytes || depth !== 1 || !bytesPerRow || height <= 1) {
      original.call(this, destination, data, layout, size);
      return;
    }
    const block = formatBlockHeight(destination.texture.format);
    const origin = destination.origin ?? {};
    const x = origin.x ?? origin[0] ?? 0;
    const y = origin.y ?? origin[1] ?? 0;
    const z = origin.z ?? origin[2] ?? 0;
    for (const band of writeBands(height, block, bytesPerRow, layout.offset ?? 0, maxBytes))
      original.call(
        this,
        { ...destination, origin: { x, y: y + band.y, z } },
        data,
        { offset: band.offset, bytesPerRow, rowsPerImage: band.blockRows },
        { width, height: band.height, depthOrArrayLayers: 1 },
      );
  };
  return () => {
    queue.writeTexture = original;
  };
}
