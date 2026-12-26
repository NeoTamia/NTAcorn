import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { E2E_TOKEN } from "./token";

// Shared steps of the operations views' browser tests (lot X).

const apiPort = Number(process.env.E2E_API_PORT ?? 18550);

/** Fresh ops state for each test, and back to it after, for the read-only suites that follow. */
export function resetOpsAround(): void {
  const reset = async () => {
    const response = await fetch(`http://127.0.0.1:${apiPort}/__e2e/reset`, { method: "POST" });
    expect(response.ok).toBe(true);
  };
  test.beforeEach(reset);
  test.afterEach(reset);
}

export async function signIn(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Administrator token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/$/);
  // The layout (and its Cmd+K listener) is mounted once the page shows.
  await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
}

/** A screenshot for the lot's report, when OPS_SCREENSHOT_DIR is set (desktop project only). */
export async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const dir = process.env.OPS_SCREENSHOT_DIR;
  if (!dir || testInfo.project.name !== "chromium") return;
  await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}
