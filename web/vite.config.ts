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
        if (/^hub-.*\.(js|css|map|woff2?|ttf)$/.test(name)) {
          fs.rmSync(path.join(assetsDir, name), { force: true });
        }
      }
    },
  };
}

/**
 * Strips legacy IE-era .woff and .ttf fallbacks from KaTeX CSS, keeping only modern .woff2
 * (~270 KB total vs 1.2 MB) so builds, git repos, and Cloudflare Workers asset uploads stay lean.
 */
function katexWoff2OnlyPlugin() {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!id.replace(/\\/g, '/').endsWith('/katex/dist/katex.min.css')) return null;
      return {
        code: code.replace(
          /,url\(fonts\/[^)]+\.woff\)\s*format\("woff"\),url\(fonts\/[^)]+\.ttf\)\s*format\("truetype"\)/g,
          '',
        ),
        map: null,
      };
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [katexWoff2OnlyPlugin(), react(), tailwindcss(), cleanHubAssetsPlugin()],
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
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('katex')) return 'vendor-katex';
          if (id.includes('highlight.js') || id.includes('lowlight') || id.includes('rehype-highlight')) {
            return 'vendor-highlight';
          }
          if (id.includes('react-markdown') || id.includes('remark-') || id.includes('rehype-') || id.includes('mdast-') || id.includes('hast-') || id.includes('micromark')) {
            return 'vendor-markdown';
          }
          if (id.includes('@tanstack') || id.includes('zustand') || id.includes('react-virtuoso')) {
            return 'vendor-data';
          }
          if (id.includes('motion') || id.includes('framer-motion')) return 'vendor-motion';
          if (id.includes('lucide-react')) return 'vendor-icons';
          if (id.includes('react-dom') || id.includes('/react/') || id.includes('\\react\\')) return 'vendor-react';
          return undefined;
        },
      },
    },
  },
});
