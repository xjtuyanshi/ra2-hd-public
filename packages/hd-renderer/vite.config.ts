import { defineConfig, type Plugin } from 'vite';
import { createReadStream, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// The HD cache (gameres/hd-cache/<map>/) is derived from the player's own game files: serve it in development only and
// never copy it into a build. HD_CACHE_DIR points the sandbox at another cache root with the same layout (for example a
// variant tree whose files link back to hd-cache), so asset variants can be reviewed side by side.
// HD_CACHE is the older name of the same setting, kept for existing review scripts.
const hdCache =
  process.env.HD_CACHE_DIR || process.env.HD_CACHE || fileURLToPath(new URL('../../gameres/hd-cache', import.meta.url));

/**
 * A block-compressed variant (.hdtc) with a gzip copy beside it (<name>.hdtc.gz) goes out as that copy with
 * Content-Encoding: gzip, as the game page's server does (vite.config.ts serveHdCache); everything else is left to the
 * public-directory server.
 */
function gzipVariants(root: string): Plugin {
  return {
    name: 'hd-cache-gzip-variants',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent((req.url ?? '').split('?')[0]!);
        if (!path.toLowerCase().endsWith('.hdtc') || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')))
          return next();
        const file = normalize(join(root, path));
        if (!file.startsWith(normalize(root))) return next();
        let size: number;
        try {
          const st = statSync(`${file}.gz`);
          if (!st.isFile()) return next();
          size = st.size;
        } catch {
          return next();
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', size);
        res.setHeader('Cache-Control', 'no-cache');
        const stream = createReadStream(`${file}.gz`);
        res.once('close', () => stream.destroy());
        stream.once('error', () => res.destroy());
        stream.pipe(res);
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  root: 'sandbox',
  publicDir: command === 'serve' ? hdCache : false,
  plugins: command === 'serve' ? [gzipVariants(hdCache)] : [],
  server: { port: 15180, strictPort: true, host: 'localhost' },
  build: { target: 'es2022', outDir: '../dist-sandbox', emptyOutDir: true },
}));
