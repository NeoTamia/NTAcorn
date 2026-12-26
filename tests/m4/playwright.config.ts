import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { runState } from "./specs/support/state";

// Browser side of the M4 acceptance (tests/m4/run.ts sets M4_STATE): the criteria of spec M4 4.6,
// one test each, in order, against the instance install.sh installed in a throwaway Docker host.
// Not part of `bun run test:e2e`: the run script builds the world first, then starts Playwright.
const state = runState();

export default defineConfig({
  testDir: "./specs",
  testMatch: "**/*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  // A criterion is a verdict: no retry hides a flaky step.
  retries: 0,
  forbidOnly: true,
  // Builds and deployments happen inside a Docker-in-Docker host.
  timeout: 12 * 60_000,
  expect: { timeout: 30_000 },
  outputDir: join(state.artifacts, "playwright"),
  reporter: [
    ["list"],
    ["json", { outputFile: join(state.artifacts, "results.json") }],
    ["html", { open: "never", outputFolder: join(state.artifacts, "html") }],
  ],
  use: {
    baseURL: state.webUrl,
    // The edge serves certificates of Caddy's internal CA (*.localhost, tls internal), which the
    // browser's store does not hold. The run checks the API against that CA itself.
    ignoreHTTPSErrors: true,
    screenshot: "on",
    trace: "on",
    video: "retain-on-failure",
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    launchOptions: {
      // The fakes (GitHub, OIDC) use *.m4.test names, which the API container also resolves; the
      // browser maps them to the loopback, where the run publishes them.
      args: ["--host-resolver-rules=MAP *.m4.test 127.0.0.1"],
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
