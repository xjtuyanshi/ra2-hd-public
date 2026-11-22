/** Extract local interface art; all derived PNGs/JSON stay outside Git. */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ShpFile } from 'ra2-formats';
import { YR_UI, yrCameos, yrPowerShapes, yrTabStrips } from '../games/yrUi.ts';
import { GameInstall } from '../node/install.ts';
import {
  writeCameos,
  writeCursor,
  writeMarks,
  writePipArt,
  writePlaceArt,
  writePowerArt,
  writeUiStrip,
} from '../node/ui.ts';

const usage =
  'usage: ui <cameos|cursor|tabs|marks|power|place|pips> --game <install> --out <dir> [--shape <file>] [--palette <file>]';
try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== '--'),
    allowPositionals: true,
    options: {
      game: { type: 'string' },
      out: { type: 'string' },
      shape: { type: 'string' },
      palette: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  const command = positionals[0];
  if (
    values.help ||
    !values.game ||
    !values.out ||
    positionals.length !== 1 ||
    !['cameos', 'cursor', 'tabs', 'marks', 'power', 'place', 'pips'].includes(command ?? '')
  ) {
    console.log(usage);
    if (!values.help) process.exitCode = 2;
  } else {
    const install = GameInstall.open(resolve(values.game), 'temperate'),
      out = resolve(values.out);
    if (command === 'cameos') {
      const entries = writeCameos({ out, ...yrCameos(install), size: YR_UI.cameoSize });
      console.log(
        JSON.stringify({
          entries: entries.length,
          buildable: entries.filter((e) => e.buildable).length,
          missing: entries.filter((e) => !e.file).map((e) => e.id),
          out,
        }),
      );
    } else if (command === 'tabs') {
      const strips = yrTabStrips(install);
      const index: Record<
        string,
        {
          tab: number;
          mix: string;
          paletteMix: string;
          file: string;
          frameSize: { width: number; height: number };
          frameCount: number;
        }[]
      > = {};
      for (const strip of strips) {
        (index[strip.side] ??= []).push({
          tab: strip.tab,
          mix: strip.mix,
          paletteMix: strip.paletteMix,
          ...writeUiStrip({ out, ...strip }),
        });
      }
      writeFileSync(join(out, 'tabs.json'), JSON.stringify(index, null, 2));
      console.log(JSON.stringify({ strips: strips.length, sides: index, out }));
    } else if (command === 'place') {
      const bytes = install.read(YR_UI.placeShape);
      if (!bytes) throw new Error(`Missing ${YR_UI.placeShape}`);
      const palette = install.palette(values.palette ?? YR_UI.placePalette);
      console.log(JSON.stringify({ ...writePlaceArt({ out, shape: ShpFile.parse(bytes), palette }), out }));
    } else if (command === 'pips') {
      const palette = install.palette(values.palette ?? YR_UI.pipPalette);
      const entries = YR_UI.pipShapes.map(({ id, file }) => {
        const bytes = install.read(file);
        if (!bytes) throw new Error(`Missing ${file}`);
        return { id, shape: ShpFile.parse(bytes), palette };
      });
      console.log(JSON.stringify({ ...writePipArt({ out, entries }), out }));
    } else if (command === 'power') {
      console.log(JSON.stringify({ ...writePowerArt({ out, entries: yrPowerShapes(install) }), out }));
    } else if (command === 'marks') {
      const file = values.shape ?? YR_UI.markShape,
        palette = values.palette ?? YR_UI.markPalette;
      const bytes = install.read(file);
      if (!bytes) throw new Error(`Missing mark shape ${file}`);
      // Extra mark shapes only with the default shape: an explicit --shape exports that shape alone.
      const extra = values.shape
        ? []
        : YR_UI.extraMarks.flatMap((group) => {
            const groupBytes = install.read(group.shape);
            if (!groupBytes) throw new Error(`Missing mark shape ${group.shape}`);
            const source = { shape: ShpFile.parse(groupBytes), palette: install.palette(group.palette) };
            return group.marks.map((mark) => ({ ...mark, source }));
          });
      console.log(
        JSON.stringify({
          ...writeMarks({
            out,
            shape: ShpFile.parse(bytes),
            palette: install.palette(palette),
            marks: [...YR_UI.marks, ...extra],
          }),
          file,
          palette,
          out,
        }),
      );
    } else {
      const file = values.shape ?? YR_UI.cursorShape,
        palette = values.palette ?? YR_UI.cursorPalette;
      const bytes = install.read(file);
      if (!bytes) throw new Error(`Missing cursor shape ${file}`);
      console.log(
        JSON.stringify({
          ...writeCursor({ out, shape: ShpFile.parse(bytes), palette: install.palette(palette) }),
          file,
          palette,
          out,
        }),
      );
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
