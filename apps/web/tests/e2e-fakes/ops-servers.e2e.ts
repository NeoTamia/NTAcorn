import { expect, test } from "@playwright/test";
import { ids } from "../fixtures/api";
import { resetOpsAround, shot, signIn } from "./ops-helpers";

// Servers (lot X): add one, copy its join command shown once, watch it come online; then a new
// join token, an edit and the refused removal of a server that hosts environments.

resetOpsAround();

test("adds a server, shows its join command once and follows it until online", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/servers");
  await page.getByRole("button", { name: "Add server" }).click();

  const dialog = page.getByRole("dialog", { name: "Add a server" });
  await dialog.getByLabel("Slug").fill("node-4");
  await dialog.getByLabel("Name").fill("Node 4");
  await dialog.getByRole("button", { name: "Add server" }).click();

  const joined = page.getByRole("dialog", { name: "Join Node 4" });
  await expect(joined.getByTestId("one-time-secret")).toContainText("ACORN_JOIN_TOKEN=e2e-join-node-4");
  await expect(joined.getByText("Shown once")).toBeVisible();
  await expect(joined.getByText("pending", { exact: true })).toBeVisible();
  await shot(page, testInfo, "servers-join-command");
  // The fake agent joins after 2.5 s; the page polls every 3 s while a server is pending.
  await expect(joined.getByText("online", { exact: true })).toBeVisible({ timeout: 15_000 });

  await joined.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Closed, the token is gone from the page.
  await expect(page.locator("body")).not.toContainText("e2e-join-node-4");
  const row = page.getByRole("list", { name: "Servers" }).getByRole("listitem").filter({ hasText: "Node 4" });
  await expect(row).toContainText("https://node-4.example.com:7443");
  await expect(page.getByText("4 servers")).toBeVisible();
});

test("refuses a taken slug with the API's problem", async ({ page }) => {
  await signIn(page);
  await page.goto("/servers");
  await page.getByRole("button", { name: "Add server" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a server" });
  await dialog.getByLabel("Slug").fill("node-2");
  await dialog.getByRole("button", { name: "Add server" }).click();
  await expect(dialog.getByRole("alert")).toContainText("SLUG_TAKEN");
});

test("rotates a join token, edits a server and explains a refused removal", async ({ page }) => {
  await signIn(page);
  await page.goto(`/servers/${ids.node3}`);
  await expect(page.getByRole("heading", { name: "Node 3", level: 1 })).toBeVisible();

  await page.getByRole("button", { name: "New join token" }).click();
  const rotation = page.getByRole("dialog", { name: "New join token for Node 3" });
  await expect(rotation.getByTestId("one-time-secret")).toContainText("ACORN_JOIN_TOKEN=");
  // Escape closes it (on the mobile bottom sheet, pointer hits on its footer are unreliable).
  await page.keyboard.press("Escape");
  await expect(rotation).toHaveCount(0);

  await page.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: "Edit Node 3" });
  await edit.getByLabel("Name").fill("Node Three");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Node Three", level: 1 })).toBeVisible();

  await page.goto(`/servers/${ids.node2}`);
  await page.getByRole("button", { name: "Remove" }).click();
  const removal = page.getByRole("alertdialog", { name: "Remove Node 2?" });
  await removal.getByRole("button", { name: "Remove server" }).click();
  await expect(removal.getByRole("alert")).toContainText("SERVER_IN_USE");
});

test("the local server offers no token nor removal", async ({ page }) => {
  await signIn(page);
  await page.goto("/servers");
  await page.getByRole("link", { name: /Local/ }).click();
  await expect(page.getByRole("heading", { name: "Local", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "New join token" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
});
