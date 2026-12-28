// vite.config.ts
import { defineConfig } from 'vite';
import { createViteLogger } from './utils/vite-logger';

export default defineConfig({
  customLogger: createViteLogger(),
  // At `info`, Vite bypasses the custom logger and writes its progress straight to the terminal, where
  // parallel builds overwrite each other's lines.
  logLevel: 'warn',
  publicDir: false,
  build: {
    lib: {
      entry: '',
      formats: ['es'],
      fileName: (_, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      external: [],
    },
    emptyOutDir: false,
    minify: 'esbuild',
  },
});
