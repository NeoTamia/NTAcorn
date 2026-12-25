import { expect, test, type Page } from "@playwright/test";
import { ids } from "../fixtures/api";
import { E2E_TOKEN } from "./token";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Administrator token").fill(E2E_TOKEN);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("lists the servers with their status, versions and certificate", async ({ page }) => {
  await signIn(page);
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Servers" }).click();
  await expect(page).toHaveURL(/\/servers$/);
  await expect(page.getByRole("heading", { name: "Servers", level: 1 })).toBeVisible();
  await expect(page.getByText("3 servers")).toBeVisible();

  const rows = page.getByRole("list", { name: "Servers" }).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  // The local server leads, then the remote ones by name.
  await expect(rows.nth(0)).toContainText("Local");
  await expect(rows.nth(0)).toContainText("in-process agent");

  const node2 = rows.filter({ hasText: "Node 2" });
  await expect(node2).toContainText("https://10.0.0.2:7443");
  await expect(node2).toContainText("0.2.0");
  await expect(node2).toContainText("28.0.1");
  await expect(node2).toContainText("expires");
  await expect(node2.getByText("online", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(node2.locator("time").first()).toHaveAttribute("datetime", "2026-12-25T09:59:50.000Z");

  const node3 = rows.filter({ hasText: "Node 3" });
  await expect(node3).toContainText("not joined yet");
  await expect(node3.getByText("pending", { exact: true }).filter({ visible: true })).toBeVisible();
});

test("opens a server and lists the environments it runs", async ({ page }) => {
  await signIn(page);
  await page.goto("/servers");
  await page.getByRole("link", { name: /Node 2/ }).click();
  await expect(page).toHaveURL(new RegExp(`/servers/${ids.node2}$`));
  await expect(page.getByRole("heading", { name: "Node 2", level: 1 })).toBeVisible();
  await expect(page.getByText("node-2.example.com")).toBeVisible();

  const placed = page.getByRole("list", { name: "Environments on this server" }).getByRole("listitem");
  await expect(placed).toHaveCount(1);
  await expect(placed).toContainText("Staging");
  await placed.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/projects/${ids.project}\\?env=staging$`));
  // The project view names the server of the selected environment.
  await expect(page.getByRole("tabpanel").getByRole("link", { name: "Server Node 2" })).toBeVisible();
});
