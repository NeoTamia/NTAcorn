import { expect, test } from "@playwright/test";
import { ids } from "../fixtures/api";
import { resetOpsAround, shot, signIn } from "./ops-helpers";

// GitHub (lot X): the manifest flow from the UI against a fake GitHub page, repository links and
// triggers (create, disable, delete).

resetOpsAround();

test("removes the App, then creates one through the manifest flow", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/git");
  await page.getByRole("button", { name: "Remove App" }).click();
  await page
    .getByRole("alertdialog", { name: "Remove the GitHub App?" })
    .getByRole("button", { name: "Remove App" })
    .click();
  await expect(page.getByText("No GitHub App yet")).toBeVisible();

  await page.getByLabel("Organization").fill("neotamia");
  await shot(page, testInfo, "git-manifest-form");
  await page.getByRole("button", { name: "Create the App on GitHub" }).click();

  // The fake GitHub answers the form post with the redirect GitHub sends after creating the App.
  await expect(page).toHaveURL(/\/git\/callback$/);
  await expect(page.getByRole("status").filter({ hasText: "is configured" })).toContainText("ntacorn-e2e");
  await expect(page.getByRole("link", { name: /Install the App/ })).toHaveAttribute(
    "href",
    "https://github.com/apps/ntacorn-e2e/installations/new"
  );
  // The code and state left the address bar.
  expect(page.url()).not.toContain("code=");
  await shot(page, testInfo, "git-manifest-done");

  // A replayed state is refused.
  await page.goto("/git/callback?code=again&state=reused");
  await expect(page.getByRole("alert")).toContainText("UNAUTHORIZED");
});

test("links a resource to a repository and unlinks another", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/git/repositories");
  const links = page.getByRole("list", { name: "Repository links" }).getByRole("listitem");
  await expect(links.filter({ hasText: "Orders API" })).toContainText("neotamia/shop /api");
  const web = links.filter({ hasText: "Web" });
  await expect(web).toContainText("not linked");

  await page.getByRole("button", { name: "Link Web" }).click();
  const dialog = page.getByRole("dialog", { name: "Link Web to a repository" });
  await dialog.getByLabel("Repository").selectOption({ label: "neotamia/docs" });
  await dialog.getByLabel("Path").fill("site");
  await dialog.getByRole("button", { name: "Link repository" }).click();
  await expect(web).toContainText("neotamia/docs /site");
  await shot(page, testInfo, "git-repository-links");

  await page.getByRole("button", { name: "Unlink Orders API" }).click();
  await page.getByRole("alertdialog", { name: "Unlink Orders API?" }).getByRole("button", { name: "Unlink" }).click();
  await expect(links.filter({ hasText: "Orders API" })).toContainText("not linked");
});

test("creates, disables and deletes triggers", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto(`/git/resources/${ids.api}`);
  await expect(page.getByRole("heading", { name: "Triggers of Orders API", level: 1 })).toBeVisible();
  const triggers = page.getByRole("list", { name: "Triggers" }).getByRole("listitem");
  await expect(triggers).toHaveCount(2);

  await page.getByRole("button", { name: "Add trigger" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a trigger" });
  await dialog.getByLabel("Pattern").fill("bad pattern");
  await dialog.getByRole("button", { name: "Add trigger" }).click();
  await expect(dialog.getByRole("alert")).toContainText("TRIGGER_PATTERN_INVALID");
  await dialog.getByLabel("Pattern").fill("release/*");
  await dialog.getByLabel("Wait for the CI to pass").uncheck();
  await dialog.getByRole("button", { name: "Add trigger" }).click();
  await expect(triggers).toHaveCount(3);
  const release = triggers.filter({ hasText: "release/*" });
  await expect(release).toContainText("ignores the CI");

  await release.getByRole("checkbox", { name: "Trigger release/* enabled" }).uncheck();
  await expect(release.getByRole("checkbox", { name: "Trigger release/* enabled" })).not.toBeChecked();
  await page.reload();
  await expect(triggers.filter({ hasText: "release/*" }).getByRole("checkbox")).not.toBeChecked();
  await shot(page, testInfo, "git-triggers");

  await page.getByRole("button", { name: "Delete trigger main" }).click();
  await page
    .getByRole("alertdialog", { name: "Delete the trigger main?" })
    .getByRole("button", { name: "Delete trigger" })
    .click();
  await expect(triggers).toHaveCount(2);
  await expect(triggers.filter({ hasText: "main" })).toHaveCount(0);
});
