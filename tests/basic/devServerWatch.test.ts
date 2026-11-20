import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';

const configFile = fileURLToPath(new URL('../../vite.config.ts', import.meta.url));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  vi.unstubAllEnvs();
});

async function temporary(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A link target standing in for the filesystem root or a home folder: many nested directories. */
async function wideTree(): Promise<string> {
  const outside = await temporary('ra2-watch-outside-');
  for (let a = 0; a < 6; a++)
    for (let b = 0; b < 6; b++) await mkdir(join(outside, `outside-${a}`, `outside-${a}-${b}`), { recursive: true });
  return outside;
}

async function serve(root: string): Promise<ViteDevServer> {
  vi.stubEnv('RA2_DEV_HTTP', '1');
  const server = await createServer({ configFile, root, logLevel: 'silent', optimizeDeps: { noDiscovery: true } });
  cleanup.push(() => server.close());
  await new Promise<void>((resolve) => {
    if (Object.keys(server.watcher.getWatched()).length) setTimeout(resolve, 1500);
    else server.watcher.once('ready', () => setTimeout(resolve, 500));
    setTimeout(resolve, 8000);
  });
  return server;
}

describe('development server source watcher', () => {
  it('never walks Wine prefixes or scratch folders, even when their links reach outside the checkout', async () => {
    const outside = await wideTree();
    const root = await temporary('ra2-watch-root-');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/module.ts'), 'export {};\n');
    // The 2026-11-19 layout: a job's scratch Wine prefix inside the checkout.
    await mkdir(join(root, '.tmp-sync2/wine-prefix/dosdevices'), { recursive: true });
    await symlink(outside, join(root, '.tmp-sync2/wine-prefix/dosdevices/z:'));
    // A prefix outside any scratch folder: its drive and user-folder links are excluded by shape.
    await mkdir(join(root, 'scratch/prefix/dosdevices'), { recursive: true });
    await mkdir(join(root, 'scratch/prefix/drive_c/users/player'), { recursive: true });
    await symlink(outside, join(root, 'scratch/prefix/dosdevices/z:'));
    await symlink(outside, join(root, 'scratch/prefix/drive_c/users/player/Documents'));
    // Control: an ordinary source link is still followed, so the assertions below are not vacuous.
    await symlink(join(outside, 'outside-0'), join(root, 'src/linked'));

    const watched = Object.keys((await serve(root)).watcher.getWatched());
    expect(watched).toContain(join(root, 'src/linked'));
    expect(watched.filter((path) => path.includes('/.tmp-sync2/'))).toEqual([]);
    expect(watched.filter((path) => /\/(dosdevices|drive_c)\/./.test(path))).toEqual([]);
    expect(watched.filter((path) => path.includes('outside-1'))).toEqual([]);
  });

  it('serves a play session with neither a file watcher nor the Vite WebSocket', async () => {
    const outside = await wideTree();
    const root = await temporary('ra2-watch-play-');
    await symlink(outside, join(root, 'linked'));
    vi.stubEnv('RA2_PLAY_SERVER', '1');
    const server = await serve(root);
    expect(server.config.server.watch).toBeNull();
    expect(server.config.server.ws).toBe(false);
    expect(server.config.server.hmr).toBe(false);
    expect(server.watcher.getWatched()).toEqual({});
  });
});
