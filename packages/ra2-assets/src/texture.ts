/** Optional offline GPU block representations; original image files remain mandatory fallbacks. */
export type BlockFormat = 'bc7' | 'bc4' | 'bc3' | 'astc4x4' | 'astc6x6';
export interface CompressedSource {
  file: string;
  format: BlockFormat;
  /**
   * 1: the file holds level 0 only, for a texture its loader samples at level 0 alone (HD effect pages); absent: the
   * complete mip chain. A loader that needs mips never takes a level-0-only file.
   */
  levels?: 1;
  /**
   * Block size of the stored texture when the picture's size is not a multiple of the block: the picture sits at the
   * top left, extended with transparent texels to this size. Only loaders that scale their UVs accept it (terrain map).
   */
  width?: number;
  height?: number;
}
