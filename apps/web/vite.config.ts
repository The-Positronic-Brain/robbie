import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // @robbie-brain/ui is a source package linked from the workspace. React must resolve to one copy
  // or hooks break at runtime with an error that points nowhere near the cause.
  resolve: { dedupe: ['react', 'react-dom', 'react-router-dom'] },
  server: {
    port: 5173,
    // The Brain Server is bound to loopback (§19.4); the dev server proxies to it so the
    // browser makes same-origin requests and no CORS policy has to be widened.
    proxy: {
      '/v1': { target: process.env.ROBBIE_API_URL ?? 'http://127.0.0.1:8080', changeOrigin: true },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
});
