import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  server: {
    // 5173 is taken by export-patent-platform (a systemd service), so use 8100.
    port: 8100,
    // Bind to all interfaces so the app is reachable from the LAN.
    host: true,
    // Forward the CopilotKit runtime calls to the Mastra server so the
    // frontend can use a relative runtimeUrl and dodge CORS entirely.
    // (The target is the server-side connection, so localhost is correct
    // even when a LAN client hits this dev server.)
    proxy: {
      '/copilotkit': {
        target: 'http://localhost:4111',
        changeOrigin: true,
      },
      // Auth + workspace routes are same-origin so the session cookie is
      // carried automatically (no CORS, no token juggling in the frontend).
      '/auth': {
        target: 'http://localhost:4111',
        changeOrigin: true,
      },
      '/workspace': {
        target: 'http://localhost:4111',
        changeOrigin: true,
      },
    },
  },
})
