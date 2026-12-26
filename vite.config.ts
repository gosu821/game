import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/** The static site has no /api/cinematics, so bake the answer and the clips into the build. */
function cinematics(): Plugin {
  const dir = path.resolve(import.meta.dirname, 'public/assets/higgsfield');
  return {
    name: 'bake-cinematics',
    generateBundle() {
      const { slots } = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { slots: Record<string, { file: string }> };
      const out: Record<string, { file: string; present: boolean }> = {};
      for (const [slot, { file }] of Object.entries(slots)) {
        const src = path.join(dir, path.basename(file)), present = existsSync(src) && statSync(src).size > 0;
        out[slot] = { file: path.basename(file), present };
        if (present) this.emitFile({ type: 'asset', fileName: `assets/higgsfield/${path.basename(file)}`, source: readFileSync(src) });
      }
      this.emitFile({ type: 'asset', fileName: 'cinematics.json', source: JSON.stringify(out) });
    },
  };
}

// `vite build --mode pages` makes a self-contained site that works from any folder, e.g. user.github.io/racing/
export default defineConfig(({ mode }) => {
  const pages = mode === 'pages';
  return {
    root: 'client',
    publicDir: false,
    base: pages ? './' : '/',
    plugins: pages ? [cinematics()] : [],
    define: pages ? { 'process.env.ROUND_SECONDS': JSON.stringify(process.env.ROUND_SECONDS ?? ''), 'process.env.INTRO_SECONDS': JSON.stringify(process.env.INTRO_SECONDS ?? '') } : {},
    build: { outDir: pages ? '../dist-pages' : '../dist', emptyOutDir: true, assetsDir: 'build', chunkSizeWarningLimit: 1600, target: 'es2022' },
  };
});
