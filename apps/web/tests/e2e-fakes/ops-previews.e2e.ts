import { expect, test } from "@playwright/test";
import { ids } from "../fixtures/api";
import { resetOpsAround, shot, signIn } from "./ops-helpers";
import { apiBaseURL } from "./session";
import { E2E_TOKEN } from "./token";

// Previews (lot X): the projects at a glance, then a project's policy edited, a fork approved and a
// preview destroyed, and the seed of the preview databases (NTA-104).

resetOpsAround();

test("lists the projects with their policy and what waits for approval", async ({ page }) => {
  await signIn(page);
  await page.goto("/previews");
  const shop = page.getByRole("list", { name: "Projects" }).getByRole("listitem").filter({ hasText: "Shop" });
  await expect(shop).toContainText("Enabled, removed after 7 days idle, at most 5");
  await expect(shop).toContainText("1 active");
  await expect(shop).toContainText("1 to approve");
  await shop.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/previews/${ids.project}$`));
});

test("edits the policy, approves a fork and destroys a preview", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto(`/previews/${ids.project}`);
  await expect(page.getByRole("heading", { name: "Previews of Shop", level: 1 })).toBeVisible();

  await page.getByRole("button", { name: "Edit policy" }).click();
  const dialog = page.getByRole("dialog", { name: "Preview policy" });
  await expect(dialog.getByLabel("User")).toHaveValue("preview");
  // The stored password is never shown; the same user keeps it.
  await expect(dialog.getByLabel(/Password/)).toHaveValue("");
  await dialog.getByLabel("Removed after idle").fill("48h");
  await dialog.getByLabel("At most at a time").fill("3");
  await dialog.getByLabel("User").fill("reviewer");
  await dialog.getByLabel(/Password/).fill("correct horse battery");
  await shot(page, testInfo, "previews-policy");
  await dialog.getByRole("button", { name: "Save policy" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const policy = page.getByRole("definition");
  await expect(policy.filter({ hasText: "2 days idle" })).toBeVisible();
  await expect(policy.filter({ hasText: "3 at a time" })).toBeVisible();
  await expect(policy.filter({ hasText: "reviewer" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("correct horse battery");

  const previews = page.getByRole("list", { name: "Previews" }).getByRole("listitem");
  const fork = previews.filter({ hasText: "PR #15" });
  await expect(fork).toContainText("awaiting_approval");
  await fork.getByRole("button", { name: "Approve PR #15" }).click();
  await expect(fork).toContainText("waiting_ci");
  await expect(fork.getByRole("button", { name: "Approve PR #15" })).toHaveCount(0);

  await page.getByRole("button", { name: "Destroy the preview of PR #12" }).click();
  await page
    .getByRole("alertdialog", { name: "Destroy the preview of PR #12?" })
    .getByRole("button", { name: "Destroy preview" })
    .click();
  await expect(previews.filter({ hasText: "PR #12" })).toContainText("deleting");
  await shot(page, testInfo, "previews-list");
});

test("seeds the preview databases from a snapshot, then from a backup, then stops (NTA-104)", async ({
  page,
  request,
}, testInfo) => {
  await request.post(`${apiBaseURL}/__e2e/database`);
  const storedSeed = async () =>
    request.get(`${apiBaseURL}/api/v1/projects/${ids.project}/preview-policy/seed`, {
      headers: { authorization: `Bearer ${E2E_TOKEN}` },
    });
  await signIn(page);
  await page.goto(`/previews/${ids.project}`);
  await expect(page.getByText("Previews start with an empty database")).toBeVisible();

  // A dump of production's database, the template of the previews.
  await page.getByRole("button", { name: "Seed previews" }).click();
  const dialog = page.getByRole("dialog", { name: "Preview seed" });
  await expect(dialog.getByLabel("Database")).toHaveValue("db");
  await expect(dialog.getByLabel("Seed from")).toHaveValue("prod-snapshot");
  await dialog.getByRole("button", { name: "Save seed" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const seed = page.getByRole("definition");
  await expect(seed.filter({ hasText: "A dump of the template's database" })).toBeVisible();
  expect(await (await storedSeed()).json()).toMatchObject({
    resourceSlug: "db",
    source: { kind: "prod-snapshot" },
    enabled: true,
  });

  // Then a given backup of its policy.
  await page.getByRole("button", { name: "Edit seed" }).click();
  await dialog.getByLabel("Seed from").selectOption("s3");
  await expect(dialog.getByLabel("Backup policy")).toHaveValue(ids.backupPolicy);
  await expect(dialog.getByLabel("Backup policy").locator("option:checked")).toHaveText(
    "Dump to offsite, 0 3 * * * UTC"
  );
  await dialog.getByLabel("Backup", { exact: true }).selectOption(ids.backupRun);
  await shot(page, testInfo, "preview-seed-dialog");
  await dialog.getByRole("button", { name: "Save seed" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(seed.filter({ hasText: "The backup of" })).toBeVisible();
  expect(await (await storedSeed()).json()).toMatchObject({
    source: { kind: "s3", policyId: ids.backupPolicy, runId: ids.backupRun },
  });
  await shot(page, testInfo, "preview-seed");

  await page.getByRole("button", { name: "Remove seed" }).click();
  await page
    .getByRole("alertdialog", { name: "Stop seeding previews?" })
    .getByRole("button", { name: "Remove seed" })
    .click();
  await expect(page.getByText("Previews start with an empty database")).toBeVisible();
  expect((await storedSeed()).status()).toBe(404);
});
