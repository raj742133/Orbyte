import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

// Excalidraw loads its drawing fonts from a URL. They are served from the app itself (never a CDN) so the CSP can stay 'self'.
const EXCALIDRAW_FONTS = resolve(__dirname, 'node_modules/@excalidraw/excalidraw/dist/prod/fonts');
const FONT_URL = '/excalidraw-assets/fonts/';
function walk(dir: string, base = ''): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n), `${base}${n}/`) : [`${base}${n}`]));
}
const excalidrawFonts = {
  name: 'orbyte-excalidraw-fonts',
  configureServer(server: { middlewares: { use: (path: string, fn: (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b?: Buffer) => void }, next: () => void) => void) => void } }) {
    server.middlewares.use(FONT_URL.slice(0, -1), (req, res, next) => {
      const rel = normalize(decodeURIComponent((req.url ?? '').split('?')[0]!)).replace(/^[\\/]+/, '');
      const file = resolve(EXCALIDRAW_FONTS, rel);
      if (!rel || !file.startsWith(EXCALIDRAW_FONTS + sep) || extname(file) !== '.woff2') return next();
      try {
        res.setHeader('content-type', 'font/woff2');
        res.end(readFileSync(file));
      } catch {
        res.statusCode = 404;
        res.end();
      }
    });
  },
  generateBundle(this: { emitFile: (f: { type: 'asset'; fileName: string; source: Buffer }) => void }) {
    for (const rel of walk(EXCALIDRAW_FONTS)) if (rel.endsWith('.woff2')) this.emitFile({ type: 'asset', fileName: `${FONT_URL.slice(1)}${rel}`, source: readFileSync(join(EXCALIDRAW_FONTS, rel)) });
  },
};

// electron-vite builds main, preload and renderer from one config (ARCHITECTURE §7).
export default defineConfig({
  main: {
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts'), 'voice-worker': resolve(__dirname, 'src/main/voice-worker.ts') } } },
  },
  preload: {
    // Sandboxed preloads must be a single CommonJS file with no external requires.
    build: {
      externalizeDeps: false,
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } },
    plugins: [react(), excalidrawFonts],
  },
});
