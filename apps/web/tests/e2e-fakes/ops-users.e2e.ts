import { expect, test } from "@playwright/test";
import { ids } from "../fixtures/api";
import { opsIds } from "./ops";
import { resetOpsAround, shot, signIn } from "./ops-helpers";

// Users (lot X): members and their roles, project roles, invitations with their link shown once,
// personal API tokens created (secret shown once) and revoked.

resetOpsAround();

test("changes a member's role, refuses to demote the last owner, edits project roles", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/users");
  const members = page.getByRole("list", { name: "Members" }).getByRole("listitem");
  await expect(members).toHaveCount(2);
  const grace = members.filter({ hasText: "Grace Member" });
  await expect(grace).toContainText("1 project role: Deployer");
  await expect(members.filter({ hasText: "Ada Owner" })).toContainText("you");

  await page.getByLabel("Organization role of Grace Member").selectOption("admin");
  await expect(page.getByLabel("Organization role of Grace Member")).toHaveValue("admin");
  await page.getByLabel("Organization role of Ada Owner").selectOption("member");
  await expect(page.getByRole("alert")).toContainText("The last owner cannot be demoted");
  await expect(page.getByLabel("Organization role of Ada Owner")).toHaveValue("owner");
  await shot(page, testInfo, "users-members");

  await grace.getByRole("link", { name: "Project roles" }).click();
  await expect(page).toHaveURL(new RegExp(`/users/${opsIds.member}$`));
  const roles = page.getByRole("list", { name: "Project roles" }).getByRole("listitem");
  await expect(roles).toHaveCount(1);
  await expect(roles.getByRole("checkbox", { name: "previews only" })).toBeChecked();
  await roles.getByLabel("Role", { exact: true }).selectOption("project_admin");
  await roles.getByRole("checkbox", { name: "previews only" }).uncheck();
  await page.getByRole("button", { name: "Save project roles" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("list", { name: "Project roles" }).getByLabel("Role", { exact: true })).toHaveValue(
    "project_admin"
  );
});

test("invites someone and shows the link once", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/users/invitations");
  const invitations = page.getByRole("list", { name: "Invitations" }).getByRole("listitem");
  await expect(invitations).toHaveCount(1);

  await page.getByRole("button", { name: "Invite" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite someone" });
  await dialog.getByLabel("Email").fill("margaret@example.com");
  await dialog.getByRole("button", { name: "Add a project" }).click();
  await dialog.getByLabel("Role", { exact: true }).selectOption("deployer");
  await dialog.getByRole("button", { name: "Send invitation" }).click();

  const created = page.getByRole("dialog", { name: "Invitation for margaret@example.com" });
  await expect(created.getByTestId("one-time-secret")).toContainText("/auth/invitation#token=");
  await shot(page, testInfo, "users-invitation-link");
  await created.getByRole("button", { name: "Done" }).click();
  await expect(page.locator("body")).not.toContainText("#token=");
  await expect(invitations).toHaveCount(2);
  await expect(invitations.filter({ hasText: "margaret@example.com" })).toContainText("1 project role");

  await page.getByRole("button", { name: "Revoke the invitation of linus@example.com" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke invitation" }).click();
  await expect(invitations).toHaveCount(1);
});

test("creates an API token with narrowed scopes, then revokes it", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/users/tokens");
  const tokens = page.getByRole("list", { name: "API tokens" }).getByRole("listitem");
  await expect(tokens).toHaveCount(1);
  await expect(tokens.first()).toContainText("acorn_pat_AbCd1234...");

  await page.getByRole("button", { name: "Create token" }).click();
  const dialog = page.getByRole("dialog", { name: "Create an API token" });
  await dialog.getByLabel("Name").fill("ci");
  await dialog.getByLabel("Only these capabilities").check();
  await dialog.getByLabel("Deploy, restart, stop").check();
  await dialog.getByRole("button", { name: "Create token" }).click();

  const created = page.getByRole("dialog", { name: "Token ci" });
  await expect(created.getByTestId("one-time-secret")).toHaveText(/^acorn_pat_S{43}$/);
  await shot(page, testInfo, "users-token-secret");
  await created.getByRole("button", { name: "Done" }).click();
  await expect(page.locator("body")).not.toContainText(`acorn_pat_${"S".repeat(43)}`);
  const ci = tokens.filter({ hasText: "ci" });
  await expect(ci).toContainText("read, deploy");
  await expect(ci).toContainText("expires");

  await page.getByRole("button", { name: "Revoke ci" }).click();
  await page.getByRole("dialog", { name: "Revoke ci?" }).getByRole("button", { name: "Revoke token" }).click();
  await expect(tokens).toHaveCount(1);
});

test("the project roles editor lists the projects", async ({ page }) => {
  await signIn(page);
  await page.goto(`/users/${opsIds.owner}`);
  await page.getByRole("button", { name: "Add a project" }).click();
  await expect(page.getByLabel("Project", { exact: true })).toHaveValue(ids.project);
});
