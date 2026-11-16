import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const fixtureOrigin = loadEnv(mode, '.', 'CALENDAR_').CALENDAR_FIXTURE_ORIGIN ?? 'http://127.0.0.1:8788'
  return {
  server: {
    proxy: {
      '/api': fixtureOrigin,
      '/auth': fixtureOrigin,
    },
  },
  }
})
