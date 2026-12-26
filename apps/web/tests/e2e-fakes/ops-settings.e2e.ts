import { expect, test } from "@playwright/test";
import { resetOpsAround, shot, signIn } from "./ops-helpers";

// Instance settings with the authentication rules, and the audit log paged and filtered (lot X).

resetOpsAround();

test("changes the sign-up and 2FA rules, and lists the sign-in providers", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/settings");
  await expect(page.getByLabel("Base domain")).toHaveValue("example.com");
  const methods = page.getByRole("list", { name: "Sign-in methods" });
  await expect(methods).toContainText("Email and password: on");
  await expect(methods).toContainText("NTAuth");
  await expect(page.getByRole("button", { name: "Save settings" })).toBeDisabled();

  await page.getByLabel(/Public sign-up/).check();
  await page.getByLabel(/Second factor required/).check();
  await shot(page, testInfo, "settings-auth");
  // From the keyboard: on the mobile viewport the header (lot W) overflows and skews pointer hits.
  await page.getByRole("button", { name: "Save settings" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(/Public sign-up/)).toBeChecked();
  await expect(page.getByLabel(/Second factor required/)).toBeChecked();
});

test("pages and filters the audit log", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/settings/audit");
  const events = page.getByRole("list", { name: "Audit events" }).getByRole("listitem");
  await expect(events).toHaveCount(50);
  await page.getByRole("button", { name: "Load older" }).click();
  await expect(events).toHaveCount(60);
  await expect(page.getByRole("button", { name: "Load older" })).toHaveCount(0);
  await shot(page, testInfo, "audit-log");

  await page.getByLabel("Outcome").selectOption("denied");
  await page.getByRole("button", { name: "Filter" }).click();
  await expect(page).toHaveURL(/outcome=denied/);
  await expect(events).toHaveCount(9);
  await expect(events.first()).toContainText("authz.denied");

  // The filters live in the address, so a reload or a shared link shows the same events.
  await page.reload();
  await expect(page.getByLabel("Outcome")).toHaveValue("denied");
  await expect(events).toHaveCount(9);
  await page.getByRole("button", { name: "Clear" }).click();
  await expect(events).toHaveCount(50);
});
