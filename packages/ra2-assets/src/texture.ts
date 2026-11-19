/** Optional offline GPU block representations; original image files remain mandatory fallbacks. */
export type BlockFormat = 'bc7' | 'bc4' | 'bc3' | 'astc4x4' | 'astc6x6';
export interface CompressedSource {
  file: string;
  format: BlockFormat;
}
