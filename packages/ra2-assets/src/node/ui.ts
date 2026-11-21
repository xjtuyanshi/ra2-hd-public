import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Palette, ShpFile } from 'ra2-formats';
import {
  buildCursorAtlas,
  buildMarkAtlas,
  buildPipArt,
  buildPlaceArt,
  buildPowerArt,
  rasterizeUiFrame,
  rasterizeUiStrip,
  type MarkDefinition,
} from '../ui.ts';
import { encodePng } from './png.ts';

export interface CameoDefinition {
  id: string;
  kind: string;
  cameo: string;
  alt?: string;
  name: string;
  uiName: string;
  owner: string[];
  techLevel: number;
  buildable: boolean;
}

export interface CameoEntry extends CameoDefinition {
  pal: string;
  file: string;
  w: number;
  h: number;
}

/** The caller owns registry discovery, archive precedence and palette selection. */
export interface CameoSource {
  shape(name: string): { shape: ShpFile; palette: Palette; pal: string } | undefined;
}

export function writeCameos(options: {
  out: string;
  definitions: readonly CameoDefinition[];
  source: CameoSource;
  size?: { width: number; height: number };
}): CameoEntry[] {
  mkdirSync(join(options.out, 'orig'), { recursive: true });
  const written = new Map<string, { pal: string; file: string; w: number; h: number }>();
  const exportShape = (name: string) => {
    if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error(`Invalid cameo output name: ${name}`);
    const key = name.toLowerCase(),
      previous = written.get(key);
    if (previous) return previous;
    const art = options.source.shape(key);
    if (!art) return { pal: 'missing', file: '', w: 0, h: 0 };
    const raster = rasterizeUiFrame(art.shape, art.palette, 0, options.size);
    const file = `orig/${key}.png`;
    writeFileSync(join(options.out, file), encodePng(raster));
    const result = { pal: art.pal, file, w: raster.width, h: raster.height };
    written.set(key, result);
    return result;
  };
  const entries = options.definitions.map((entry) => {
    const art = exportShape(entry.cameo);
    if (entry.alt) exportShape(entry.alt);
    return {
      ...entry,
      cameo: entry.cameo.toLowerCase(),
      ...(entry.alt ? { alt: entry.alt.toLowerCase() } : {}),
      ...art,
    };
  });
  writeFileSync(join(options.out, 'cameos.json'), JSON.stringify(entries, null, 1));
  return entries;
}

export function writeCursor(options: { out: string; shape: ShpFile; palette: Palette; types?: readonly unknown[] }): {
  frames: number;
  width: number;
  height: number;
} {
  const { image, index } = buildCursorAtlas(options.shape, options.palette, options.types);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, 'cursor.png'), encodePng(image));
  writeFileSync(join(options.out, 'cursor.json'), JSON.stringify(index, null, 2));
  return { frames: index.frames.length, width: image.width, height: image.height };
}

/** File names and archive metadata are supplied by the game policy, never selected by the raster writer. */
export function writeUiStrip(options: { out: string; file: string; shape: ShpFile; palette: Palette }): {
  file: string;
  frameSize: { width: number; height: number };
  frameCount: number;
} {
  if (!/^[a-z0-9_-]+\.png$/i.test(options.file)) throw new Error('Invalid UI strip output name');
  const image = rasterizeUiStrip(options.shape, options.palette);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, options.file), encodePng(image));
  return {
    file: options.file,
    frameSize: { width: options.shape.cx, height: options.shape.cy },
    frameCount: options.shape.count,
  };
}

/** Writes marks.png and marks.json (src/graphics/frameMarks.ts) for the listed frames of one shape. */
export function writeMarks(options: {
  out: string;
  shape: ShpFile;
  palette: Palette;
  marks: readonly MarkDefinition[];
  scale?: number;
}): { marks: number; width: number; height: number } {
  const { image, manifest } = buildMarkAtlas(options.shape, options.palette, options.marks, options.scale);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, manifest.file), encodePng(image));
  writeFileSync(join(options.out, 'marks.json'), JSON.stringify(manifest));
  return { marks: manifest.marks.length, width: image.width, height: image.height };
}

/** Writes power.json (see buildPowerArt) for the listed sides. */
export function writePowerArt(options: {
  out: string;
  entries: readonly { side: number; shape: ShpFile; palette: Palette }[];
}): { sides: string[] } {
  const manifest = buildPowerArt(options.entries);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, 'power.json'), JSON.stringify(manifest));
  return { sides: Object.keys(manifest.sides) };
}

/** Writes pips.json (see buildPipArt). */
export function writePipArt(options: {
  out: string;
  entries: readonly { id: string; shape: ShpFile; palette: Palette }[];
}): { shapes: { id: string; frames: number }[] } {
  const manifest = buildPipArt(options.entries);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, 'pips.json'), JSON.stringify(manifest));
  return { shapes: manifest.shapes.map((shape) => ({ id: shape.id, frames: shape.frames.filter(Boolean).length })) };
}

/** Writes place.json (see buildPlaceArt). */
export function writePlaceArt(options: { out: string; shape: ShpFile; palette?: Palette }): { frames: number } {
  const manifest = buildPlaceArt(options.shape, options.palette);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, 'place.json'), JSON.stringify(manifest));
  return { frames: manifest.frames.length };
}
