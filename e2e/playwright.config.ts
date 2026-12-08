import { defineConfig, devices } from '@playwright/test';

// One shared relay, so the browsers run one after another and each ends its own drill.
export default defineConfig({
  testDir: '.',
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: process.env.REPORT_DIR || 'report' }]],
  use: {
    baseURL: process.env.BASE_URL || 'https://localhost:8443',
    // shortcut: trusts Caddy's throwaway local CA in the scratch stack; staging must use a real certificate.
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
