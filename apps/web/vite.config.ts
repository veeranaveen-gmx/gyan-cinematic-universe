import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // The API runs on :8080 in development; the browser only ever talks to one origin. changeOrigin stays false so
    // the API sees the browser's Host (localhost:5173), which must match the Origin of writes (auth/hook.ts).
    proxy: Object.fromEntries(
      ['/v1', '/healthz', '/readyz'].map((p) => [p, { target: 'http://localhost:8080', changeOrigin: false }]),
    ),
  },
  build: { outDir: 'dist', sourcemap: true },
});
