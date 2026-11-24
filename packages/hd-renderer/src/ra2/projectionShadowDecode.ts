/**
 * Decode a redraw projection's shadow layers (one PNG per light direction) into one 8-bit array, layer after layer:
 * the red channel of each page. Pure browser APIs (fetch, createImageBitmap, OffscreenCanvas), so it runs the same
 * in projectionShadowWorker.ts and, where Workers are missing, on the calling thread. On the page's own thread the
 * eight `getImageData` reads and the per-pixel loop of a 1280 x 1466 page set took tens of milliseconds inside the
 * frame that first showed the type; the library therefore decodes in a Worker (see VoxelProjectionLibrary).
 */
export async function decodeShadowLayers(
  urls: readonly string[],
  width: number,
  height: number,
  signal?: AbortSignal,
  /** Output at this share of the page size (0.5: the Mac mini look tier's half-size projection pages). */
  scale = 1,
): Promise<Uint8Array> {
  const results = await Promise.allSettled(
    urls.map(async (url) => {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      return createImageBitmap(await response.blob(), {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
        imageOrientation: 'none',
      });
    }),
  );
  const bitmaps = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  try {
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (signal?.aborted || bitmaps.some((bitmap) => bitmap.width !== width || bitmap.height !== height))
      throw new Error('cancelled or shadow atlas dimensions differ from manifest');
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Cannot decode projection shadow pixels');
    const data = new Uint8Array(w * h * urls.length);
    bitmaps.forEach((bitmap, layer) => {
      context.clearRect(0, 0, w, h);
      if (scale === 1) context.drawImage(bitmap, 0, 0);
      else {
        context.imageSmoothingQuality = 'high';
        context.drawImage(bitmap, 0, 0, w, h);
      }
      const rgba = context.getImageData(0, 0, w, h).data;
      const base = layer * w * h;
      for (let pixel = 0; pixel < w * h; pixel++) data[base + pixel] = rgba[pixel * 4]!;
    });
    return data;
  } finally {
    for (const bitmap of bitmaps) bitmap.close();
  }
}
