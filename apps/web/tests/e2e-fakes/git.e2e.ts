import { expect, test, type Page } from "@playwright/test";
import { ids } from "../fixtures/api";
import { E2E_TOKEN } from "./token";

// Read views of the Git integration (M3) against the API app over a fake Git service.

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Administrator token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("shows the GitHub App and its installations without any secret", async ({ page }) => {
  await signIn(page);
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Git" }).click();
  await expect(page).toHaveURL(/\/git$/);
  await expect(page.getByRole("heading", { name: "Git", level: 1 })).toBeVisible();

  const app = page.getByRole("definition").filter({ hasText: "ntacorn-shop" });
  await expect(app.getByRole("link", { name: /ntacorn-shop/ })).toHaveAttribute(
    "href",
    "https://github.com/apps/ntacorn-shop"
  );
  await expect(page.getByText("4242", { exact: true })).toBeVisible();
  await expect(page.getByText("never shown")).toBeVisible();
  await expect(page.getByText("2 accounts, 2 repositories")).toBeVisible();

  const installations = page
    .getByRole("list", { name: "Installations" })
    .getByRole("listitem")
    .filter({
      has: page.getByRole("heading", { level: 3 }),
    });
  await expect(installations).toHaveCount(2);
  const neotamia = page.getByRole("list", { name: "Repositories of neotamia" }).getByRole("listitem");
  await expect(neotamia).toHaveCount(2);
  await expect(neotamia.filter({ hasText: "neotamia/shop" })).toContainText("private");
  await expect(neotamia.filter({ hasText: "neotamia/docs" })).toContainText("public");
  await expect(installations.filter({ hasText: "octo" })).toContainText("suspended");

  // The client id is public, but the page has no reason to show it; secrets never reach the API body.
  await expect(page.locator("body")).not.toContainText("Iv1.0123456789abcdef");
});

test("a resource shows its linked repository and triggers, another teaches the link", async ({ page }) => {
  await signIn(page);
  await page.goto(`/resources/${ids.api}`);
  await page.getByRole("tab", { name: "Git" }).click();
  await expect(page).toHaveURL(/tab=git/);

  const link = page.getByRole("definition").getByRole("link", { name: /neotamia\/shop/ });
  await expect(link).toHaveAttribute("href", "https://github.com/neotamia/shop/tree/main/api");
  await expect(page.getByLabel("Linked repository")).toContainText("api");
  await expect(page.getByLabel("Linked repository")).toContainText("main");

  const triggers = page.getByRole("list", { name: "Triggers" }).getByRole("listitem");
  await expect(triggers).toHaveCount(2);
  await expect(triggers.nth(0)).toContainText("branch");
  await expect(triggers.nth(0)).toContainText("waits for the CI");
  await expect(triggers.nth(1)).toContainText("v*");
  await expect(triggers.nth(1)).toContainText("ignores the CI");
  await expect(triggers.nth(1)).toContainText("disabled");

  await page.goto(`/resources/${ids.web}?tab=git`);
  await expect(page.getByText("Not linked to a repository")).toBeVisible();
  await expect(page.getByText("acorn resource link web <owner/repo>")).toBeVisible();
  await expect(page.getByText("acorn trigger add web --branch main")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a project shows its preview policy and its previews", async ({ page }) => {
  await signIn(page);
  await page.getByRole("link", { name: /Shop/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`/projects/${ids.project}`));

  const policy = page.getByLabel("Preview policy");
  await expect(policy).toContainText("Enabled");
  await expect(policy).toContainText("Production");
  await expect(policy).toContainText("7 days idle");
  await expect(policy).toContainText("Must pass first");
  await expect(policy).toContainText("user preview");
  await expect(policy).toContainText("5 at a time");

  const previews = page.getByRole("list", { name: "Previews" }).getByRole("listitem");
  await expect(previews).toHaveCount(2);
  const fork = previews.filter({ hasText: "PR #15" });
  await expect(fork).toContainText("fork");
  await expect(fork.getByText("awaiting_approval", { exact: true })).toBeVisible();
  await expect(fork).toContainText("acorn preview approve 15");

  const active = previews.filter({ hasText: "PR #12" });
  await expect(active.getByText("active", { exact: true })).toBeVisible();
  await expect(active).toContainText("feature/cart@3f6c1d2");
  await expect(active.getByRole("link", { name: /api-pr-12-shop\.preview\.example\.com/ })).toHaveAttribute(
    "href",
    "https://api-pr-12-shop.preview.example.com"
  );
  await expect(active.locator("time")).toHaveAttribute("datetime", "2027-01-01T09:00:00.000Z");

  // The pull request opens the tab of its preview environment.
  await active.getByRole("link", { name: "PR #12" }).click();
  await expect(page).toHaveURL(/env=pr-12/);
  await expect(page.getByRole("tab", { name: "PR #12", selected: true })).toBeVisible();
});
