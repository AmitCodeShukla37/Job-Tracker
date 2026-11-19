import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Used by "npm run build" and, in development, by server/index.js (Vite runs inside the
// Job Tracker server as middleware, so the API and the front end share one origin).
export default defineConfig({
  plugins: [react()],
})
