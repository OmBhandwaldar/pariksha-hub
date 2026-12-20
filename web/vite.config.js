import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [react()], server: { proxy: { '/api': 'http://localhost:8080', '/sim': 'http://localhost:8080' } } });
