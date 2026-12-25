import { defineConfig, devices } from "@playwright/test";

// Loopback ports away from common defaults, overridable when another local project uses them.
const apiPort = Number(process.env.E2E_API_PORT ?? 18490);
const webPort = Number(process.env.E2E_WEB_PORT ?? 18491);
const apiBaseURL = `http://127.0.0.1:${apiPort}`;
const webBaseURL = `http://127.0.0.1:${webPort}`;
const databaseURL = process.env.TEST_DATABASE_URL;

if (!databaseURL) throw new Error("TEST_DATABASE_URL is required for browser tests");

export default defineConfig({
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  fullyParallel: false,
  globalSetup: "./apps/web/tests/e2e/global-setup.ts",
  outputDir: "./test-results/playwright",
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  retries: process.env.CI ? 1 : 0,
  testDir: "./apps/web/tests/e2e",
  testMatch: "**/*.e2e.ts",
  timeout: 45_000,
  use: {
    baseURL: webBaseURL,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  webServer: [
    {
      command: "bun apps/api/src/index.ts",
      env: {
        ...process.env,
        API_HOST: "127.0.0.1",
        API_PORT: String(apiPort),
        CORS_ORIGINS: webBaseURL,
        DATABASE_URL: databaseURL,
        NODE_ENV: "test",
      },
      reuseExistingServer: false,
      timeout: 60_000,
      url: `${apiBaseURL}/ready`,
    },
    {
      command: `bun --bun run --cwd apps/web dev -- --host 127.0.0.1 --port ${webPort}`,
      env: {
        ...process.env,
        NODE_ENV: "test",
        NUXT_API_BASE_URL: apiBaseURL,
        NUXT_PUBLIC_API_BASE_URL: apiBaseURL,
      },
      reuseExistingServer: false,
      timeout: 60_000,
      url: webBaseURL,
    },
  ],
  workers: 1,
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
});
