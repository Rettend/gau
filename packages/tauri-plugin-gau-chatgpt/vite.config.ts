import { defineConfig } from 'vite-plus'

export default defineConfig({
  pack: {
    entry: ['guest-js/index.ts'],
    format: ['esm'],
    target: 'node20',
    sourcemap: true,
    dts: true,
    clean: true,
    outDir: 'dist',
    fixedExtension: false,
    minify: true,
    deps: {
      neverBundle: ['@tauri-apps/api/core', '@tauri-apps/api/event'],
    },
  },
})
