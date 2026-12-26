import { defineConfig } from 'vite';

export default defineConfig({
  root: 'client',
  publicDir: false,
  build: { outDir: '../dist', emptyOutDir: true, assetsDir: 'build', chunkSizeWarningLimit: 1600, target: 'es2022' },
});
