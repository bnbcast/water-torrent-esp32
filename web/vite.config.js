import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' keeps the built site working on GitHub Pages project sites
// (https://<user>.github.io/<repo>/) as well as on localhost.
export default defineConfig({
  plugins: [react()],
  base: process.env.VITE_BASE_PATH || './',
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
  },
});
