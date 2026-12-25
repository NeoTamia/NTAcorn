import { defineConfig, devices } from "@playwright/test";

// Browser tests of the server views (lot N) and the Git views (lot R) against the API app over
// fakes: no database, so they run apart from the root configuration, whose API needs PostgreSQL.
// The defaults are lot N's ports; lot R ran them with E2E_API_PORT=18600 and E2E_WEB_PORT=18601.
const apiPort = Number(process.env.E2E_API_PORT ?? 18550);
const webPort = Number(process.env.E2E_WEB_PORT ?? 18551);
const apiBaseURL = `http://127.0.0.1:${apiPort}`;
const webBaseURL = `http://127.0.0.1:${webPort}`;

export default defineConfig({
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  fullyParallel: false,
  outputDir: "../../test-results/playwright-web",
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  retries: process.env.CI ? 1 : 0,
  testDir: "./tests/e2e-fakes",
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
      command: "bun tests/e2e-fakes/api.ts",
      env: { ...process.env, E2E_API_PORT: String(apiPort), E2E_WEB_ORIGIN: webBaseURL, NODE_ENV: "test" },
      reuseExistingServer: false,
      timeout: 60_000,
      url: `${apiBaseURL}/health`,
    },
    {
      command: `bun --bun nuxt dev --host 127.0.0.1 --port ${webPort}`,
      env: {
        ...process.env,
        NODE_ENV: "test",
        NUXT_API_BASE_URL: apiBaseURL,
        NUXT_PUBLIC_API_BASE_URL: apiBaseURL,
      },
      reuseExistingServer: false,
      timeout: 120_000,
      url: webBaseURL,
    },
  ],
  workers: 1,
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
});
