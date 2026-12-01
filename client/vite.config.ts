import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const target = process.env.API_PROXY ?? 'http://localhost:4000';
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': target, '/socket.io': { target, ws: true } } },
});
