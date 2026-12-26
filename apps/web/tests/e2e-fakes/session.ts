import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { E2E_PASSWORD, E2E_TOKEN } from "./token";

/** The fake API of playwright.config.ts, for the test controls under /__e2e. */
export const apiBaseURL = `http://127.0.0.1:${Number(process.env.E2E_API_PORT ?? 18550)}`;

export async function resetApi(request: APIRequestContext): Promise<void> {
  await request.post(`${apiBaseURL}/__e2e/reset`);
}

/** Signs in with the administrator token (M1), behind the disclosure of the sign-in page. */
export async function signInWithToken(page: Page): Promise<void> {
  await page.goto("/login");
  const disclosure = page.getByRole("button", { name: "Use an administrator token" });
  await disclosure.or(page.getByLabel("Administrator token")).first().waitFor();
  if (await disclosure.isVisible()) await disclosure.click();
  await page.getByLabel("Administrator token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
}

/** Signs in with an email and the fake users' password, landing on the projects. */
export async function signInAs(page: Page, email: string): Promise<void> {
  await page.goto("/auth/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
}

/** Opens a section of the shell: the sidebar on desktop, the navigation sheet on small screens. */
export async function openSection(page: Page, name: string): Promise<void> {
  const menu = page.getByRole("button", { name: "Open the navigation" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name }).click();
}

/**
 * Simulates the useCan of lot V for a viewer: until V merges, the stub allows everything. The dev
 * server serves the composable as its own module, whose `return true` becomes "read only". Once V's
 * implementation reads GET /users/me, the pattern is gone and the real composable decides.
 */
export async function simulateReadOnlyUseCan(page: Page): Promise<void> {
  await page.route(/\/composables\/useCan\.ts(\?|$)/, async route => {
    const response = await route.fetch();
    const source = await response.text();
    const toValue = /(\w+)\(action\);/.exec(source)?.[1];
    const body = toValue ? source.replace("return true;", `return ${toValue}(action) === "read";`) : source;
    await route.fulfill({ response, body });
  });
}
