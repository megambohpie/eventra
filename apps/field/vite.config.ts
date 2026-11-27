import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

/**
 * Dev memakai HTTPS (sertifikat self-signed) karena kamera ponsel (getUserMedia) hanya boleh di
 * konteks aman. API di-proxy lewat origin yang sama agar tidak terblokir mixed content.
 */
export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), ...(command === 'serve' ? [basicSsl()] : [])],
  envDir: '../..',
  server: {
    port: 5175,
    strictPort: true,
    host: true,
    // Dev: izinkan akses lewat domain tunnel HTTPS (login sidik jari/PIN butuh domain, bukan IP).
    allowedHosts: true,
    proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: true } },
  },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
}));
