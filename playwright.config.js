import { defineConfig, devices } from '@playwright/test'

// Browser tests against the real backend on a generated library (e2e/serve-backend.js).
const apiPort = process.env.E2E_API_PORT ?? '3990'
const webPort = process.env.E2E_WEB_PORT ?? '5990'

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: `http://localhost:${webPort}` },
  projects: [
    { name: 'phone-chromium', use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } } },
    { name: 'phone-webkit', use: { ...devices['iPhone 13'], viewport: { width: 390, height: 844 } } },
  ],
  webServer: [
    {
      command: 'node e2e/serve-backend.js',
      url: `http://localhost:${apiPort}/api/settings`,
      env: { E2E_API_PORT: apiPort },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `npx vite --port ${webPort} --strictPort`,
      url: `http://localhost:${webPort}`,
      env: { PORT: apiPort },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
})
