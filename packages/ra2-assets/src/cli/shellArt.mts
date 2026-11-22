/** Dump named front-end shapes (SHP + palette pairs) from the player's own install as PNG strips; output stays outside Git. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GameInstall } from '../node/install.ts';
import { writeUiStrip } from '../node/ui.ts';

const [game, out, ...pairs] = process.argv.slice(2).filter((a) => a !== '--');
if (!game || !out || !pairs.length) {
  console.log('usage: shell-art <install> <out> <shape>:<palette> | raw:<file> ...');
  process.exitCode = 2;
} else {
  const install = GameInstall.open(resolve(game), 'temperate');
  for (const pair of pairs) {
    if (pair.startsWith('raw:')) {
      // Copy a named file (e.g. a PCX) out of the archives unchanged.
      const name = pair.slice(4);
      const bytes = install.read(name);
      if (!/^[a-z0-9_.-]+$/i.test(name) || !bytes) {
        console.log(JSON.stringify({ name, missing: true }));
        continue;
      }
      mkdirSync(resolve(out), { recursive: true });
      writeFileSync(join(resolve(out), name.toLowerCase()), bytes);
      console.log(JSON.stringify({ name, bytes: bytes.length }));
      continue;
    }
    const [shape, palette] = pair.split(':');
    const shp = install.shp(`${shape}.shp`);
    if (!shp || !palette) {
      console.log(JSON.stringify({ shape, missing: true }));
      continue;
    }
    const r = writeUiStrip({
      out: resolve(out),
      file: `${shape}.png`,
      shape: shp,
      palette: install.palette(`${palette}.pal`),
    });
    console.log(JSON.stringify({ shape, palette, ...r }));
  }
}
