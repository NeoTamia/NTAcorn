// Browser steps shared by the criteria: signing in and out, reading what the shell shows.
import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { totp, msUntilNextStep } from "../../totp";
import { runState, shared, share } from "./state";

/** The account menu of the shell: its accessible name carries the signed-in user. */
export const accountMenu = (page: Page) => page.getByRole("button", { name: /^Account menu/ });

export async function signOut(page: Page): Promise<void> {
  await accountMenu(page).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/auth\/login/);
}

/** The TOTP code of `secret`, waiting for the next step when the current one was just used. */
let lastStep = -1;
export async function freshCode(secret: string): Promise<string> {
  const step = Math.floor(Date.now() / 30_000);
  if (step === lastStep) await new Promise(resolve => setTimeout(resolve, msUntilNextStep() + 500));
  lastStep = Math.floor(Date.now() / 30_000);
  return totp(secret);
}

/** Email and password on the login page, then the TOTP code when the account has one. */
export async function signInWithPassword(
  page: Page,
  account: { email: string; password: string; totpSecret?: string | undefined }
): Promise<void> {
  await page.goto("/auth/login");
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password").fill(account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  if (account.totpSecret) {
    await expect(page).toHaveURL(/\/auth\/two-factor/);
    await page.getByLabel("Authentication code").fill(await freshCode(account.totpSecret));
    await page.getByRole("button", { name: "Verify" }).click();
  }
  await expect(accountMenu(page)).toBeVisible();
}

/** The owner's signed-in browser context, from the storage state criterion 1 or 2 saved. */
export async function ownerContext(browser: Browser): Promise<BrowserContext> {
  const storage = shared().ownerStorage;
  if (!storage) throw new Error("no owner session: criteria 1 and 2 did not sign the owner in");
  return browser.newContext({ storageState: storage });
}

export async function saveOwnerSession(page: Page): Promise<void> {
  const file = `${runState().sharedFile}.owner-storage.json`;
  await page.context().storageState({ path: file });
  share({ ownerStorage: file });
}

/** An API v1 URL, for `context.request` calls made with the cookies of a signed-in browser. */
export const apiUrl = (path: string) => `${runState().apiUrl}/api/v1${path}`;

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
