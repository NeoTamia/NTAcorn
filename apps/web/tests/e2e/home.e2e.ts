import { expect, test } from "@playwright/test";

test("asks for the administrator token first", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "NTAcorn" })).toBeVisible();
  await expect(page.getByLabel("Administrator token")).toBeVisible();
});

// The e2e API runs without ACORN_ADMIN_TOKEN, so it refuses every token: the token must not be kept.
test("keeps a token the API rejects out of the session", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Administrator token").fill("e2e-".repeat(10));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toContainText("rejected this token");
  expect(await page.evaluate(() => sessionStorage.getItem("ntacorn:admin-token"))).toBeNull();
});
