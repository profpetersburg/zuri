import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = 'http://localhost:3000';
// The API only accepts state-changing calls from its own origin, so the dev proxy presents that origin.
const proxy = { target: api, configure: (p: any) => p.on('proxyReq', (r: any) => r.setHeader('origin', api)) };

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': proxy, '/webhooks': proxy } },
});
