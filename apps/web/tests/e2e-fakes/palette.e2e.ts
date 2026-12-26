import { expect, test } from "@playwright/test";
import { ids } from "../fixtures/api";
import { resetOpsAround, shot, signIn } from "./ops-helpers";

// Command palette (NTA-53, lot X): Cmd+K or Ctrl+K, a combobox over a listbox, keyboard only;
// navigation to resources, servers and pages; deploy and restart after a second Enter; the
// terminal of a resource (M4-E) against the echoing fake agent.

resetOpsAround();

const palette = (page: import("@playwright/test").Page) => page.getByTestId("command-palette");

test("opens with Ctrl+K and Cmd+K, navigates with the keyboard only", async ({ page }, testInfo) => {
  await signIn(page);
  await page.keyboard.press("Control+k");
  const combobox = palette(page).getByRole("combobox", { name: "Search commands" });
  await expect(combobox).toBeFocused();
  await expect(palette(page).getByRole("listbox", { name: "Commands" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette(page)).toHaveCount(0);

  await page.keyboard.press("Meta+k");
  await expect(combobox).toBeFocused();
  await combobox.fill("orders");
  const options = palette(page).getByRole("option");
  await expect(options.first()).toContainText("Orders API");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await expect(combobox).toHaveAttribute("aria-activedescendant", /palette-option-resource-/);
  await shot(page, testInfo, "palette-search");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/resources/${ids.api}$`));
  await expect(palette(page)).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await combobox.fill("node 2");
  await expect(options.first()).toContainText("Node 2");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/servers/${ids.node2}$`));

  await page.keyboard.press("Control+k");
  await combobox.fill("audit");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings\/audit$/);
});

test("deploys and restarts after a second Enter, and Escape cancels", async ({ page }) => {
  await signIn(page);
  await page.keyboard.press("Control+k");
  const combobox = palette(page).getByRole("combobox");
  await combobox.fill("deploy web");
  const options = palette(page).getByRole("option");
  await expect(options.first()).toContainText("Deploy Web");
  await page.keyboard.press("Enter");
  const confirm = palette(page).getByRole("alertdialog");
  await expect(confirm).toContainText("Deploy Web in Shop / Production?");
  // Escape cancels the confirmation and keeps the palette.
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(palette(page)).toBeVisible();

  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(palette(page).getByTestId("palette-status")).toHaveText(/^Deployment \d+ of Web queued\.$/);

  await combobox.fill("restart orders");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect(options.first()).toContainText("Restart Orders API");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(palette(page).getByTestId("palette-status")).toHaveText("Orders API is restarting.");
});

test("opens the terminal of a resource and echoes a command", async ({ page }, testInfo) => {
  await signIn(page);
  await page.keyboard.press("Control+k");
  await palette(page).getByRole("combobox").fill("terminal web");
  await expect(palette(page).getByRole("option").first()).toContainText("Open a terminal in Web");
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Terminal: Web" });
  await expect(dialog.getByTestId("terminal-status")).toContainText("Connected to Web.");
  const terminal = dialog.getByTestId("terminal");
  await expect(terminal).toContainText("e2e shell");
  await page.keyboard.type("echo hello-from-xterm");
  await page.keyboard.press("Enter");
  await expect(terminal).toContainText("hello-from-xterm");
  // Escape belongs to the terminal: the dialog stays open.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await shot(page, testInfo, "terminal");

  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(dialog.getByTestId("terminal-status")).toContainText("The shell exited. Exit code 0.");
  await expect(dialog.getByRole("button", { name: "Reconnect" })).toBeVisible();
});

test("opens the terminal from the resource page (NTA-102)", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto(`/resources/${ids.web}`);
  await expect(page.getByRole("heading", { name: "Web", level: 1 })).toBeVisible();
  await shot(page, testInfo, "resource-page-terminal-button");
  await page.getByRole("button", { name: "Terminal" }).click();

  const dialog = page.getByRole("dialog", { name: "Terminal: Web" });
  await expect(dialog).toContainText("Shop / Production");
  await expect(dialog.getByTestId("terminal-status")).toContainText("Connected to Web.");
  await page.keyboard.type("echo from-the-resource-page");
  await page.keyboard.press("Enter");
  await expect(dialog.getByTestId("terminal")).toContainText("from-the-resource-page");
  await shot(page, testInfo, "resource-terminal");
});
