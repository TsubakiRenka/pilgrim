import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 开发服务器：把 /api 与 /healthz 代理到本机 Fastify（默认 3000）。
export default defineConfig({
  plugins: [react()],
  // Only the optional, dynamically loaded wlipsync chunk uses top-level await.
  esbuild: { supported: { 'top-level-await': true } },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
      '/healthz': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
