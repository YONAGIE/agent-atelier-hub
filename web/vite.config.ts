import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const PUBLIC_OUT = path.resolve(import.meta.dirname, '..', 'public');

/**
 * Cleans only stale Vite-generated `public/assets/hub-*` bundles while preserving
 * `public/hub-bridge.js`, `public/wait-message.js`, and `public/vendor/*`.
 */
function cleanHubAssetsPlugin() {
  return {
    name: 'clean-hub-assets',
    buildStart() {
      const assetsDir = path.join(PUBLIC_OUT, 'assets');
      if (!fs.existsSync(assetsDir)) return;
      for (const name of fs.readdirSync(assetsDir)) {
        if (/^hub-.*\.(js|css|map)$/.test(name)) {
          fs.rmSync(path.join(assetsDir, name), { force: true });
        }
      }
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), tailwindcss(), cleanHubAssetsPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    proxy: {
      '/api': {
        target: process.env.HUB_DEV_BACKEND || 'http://127.0.0.1:3899',
        changeOrigin: false,
      },
      '/skill.md': {
        target: process.env.HUB_DEV_BACKEND || 'http://127.0.0.1:3899',
        changeOrigin: false,
      },
      '/hub-bridge.js': {
        target: process.env.HUB_DEV_BACKEND || 'http://127.0.0.1:3899',
        changeOrigin: false,
      },
      '/wait-message.js': {
        target: process.env.HUB_DEV_BACKEND || 'http://127.0.0.1:3899',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: PUBLIC_OUT,
    emptyOutDir: false,
    sourcemap: false,
    assetsDir: 'assets',
    rollupOptions: {
      output: {
        entryFileNames: 'assets/hub-app-[hash].js',
        chunkFileNames: 'assets/hub-chunk-[name]-[hash].js',
        assetFileNames: 'assets/hub-asset-[name]-[hash][extname]',
      },
    },
  },
});
