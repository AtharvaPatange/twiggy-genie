import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API = 'http://localhost:4100';

// The API authenticates the web app with an httpOnly cookie and checks that the
// Origin of a write matches the Host header. The proxy therefore keeps the
// original Host (changeOrigin stays off) so dev behaves exactly like production.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // If 5173 is taken by another project, Vite moves to the next free port and prints it.
    strictPort: false,
    proxy: {
      '/api': { target: API, changeOrigin: false },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': { target: API, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
