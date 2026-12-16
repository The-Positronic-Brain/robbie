import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The desktop bundle is entirely local. There is no dev proxy and no remote font stylesheet:
 * every request the WebView could make is blocked by the CSP in `tauri.conf.json`, and all
 * traffic to the Brain Server goes out through the Rust side (`brain_request`) so the token
 * never enters the WebView.
 */
export default defineConfig({
  plugins: [react()],
  // @robbie-brain/ui is a source package linked from the workspace. React must resolve to one copy
  // or hooks break at runtime with an error that points nowhere near the cause.
  resolve: { dedupe: ['react', 'react-dom', 'react-router-dom'] },
  server: { port: 5174, strictPort: true },
  // Tauri surfaces build errors better than a minified stack trace does.
  build: { outDir: 'dist', sourcemap: true, target: 'es2022' },
  clearScreen: false,
});
