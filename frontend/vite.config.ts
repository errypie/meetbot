import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Сборка кладётся в ../web — её отдаёт meetbot с корня.
// В разработке /api и /openapi.yaml проксируются на meetbot (по умолчанию 8780).
const backend = process.env.MEETBOT_URL ?? 'http://127.0.0.1:8780'

export default defineConfig({
  plugins: [react()],
  build: { outDir: '../web', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: { '/api': backend, '/openapi.yaml': backend },
  },
})
