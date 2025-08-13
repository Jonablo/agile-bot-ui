import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api-bot': {
        target: 'http://localhost:5678',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api-bot/, '')
      }
    }
  }
})
