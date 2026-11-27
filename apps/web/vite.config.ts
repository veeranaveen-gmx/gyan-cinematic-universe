import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // The API runs on :8080 in development; the browser only ever talks to one origin.
    proxy: { '/v1': 'http://localhost:8080', '/healthz': 'http://localhost:8080', '/readyz': 'http://localhost:8080' },
  },
  build: { outDir: 'dist', sourcemap: true },
});
