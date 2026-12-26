import { expect, test, type APIRequestContext } from "@playwright/test";
import { ids } from "../fixtures/api";
import { shot } from "./ops-helpers";
import { E2E_PASSWORD } from "./token";
import { apiBaseURL, resetApi, signInAs } from "./session";

// The core UI (lot W) against the fake API: sign-in, then a project, then a variable changed while
// a deployment runs (NTA-44: a pending change, the running deployment untouched), its live logs, a
// restart, and the same screens for a viewer without any action (spec M4 4.6, criteria 5 to 7). The
// guard and useCan of lot V decide on the fake users' roles.

interface FakeState {
  restarts: string[];
  deployments: { id: string; resourceId: string; revision: number; status: string; specHash?: string }[];
}

async function fakeState(request: APIRequestContext): Promise<FakeState> {
  return (await (await request.get(`${apiBaseURL}/__e2e/state`)).json()) as FakeState;
}

async function revision(request: APIRequestContext, number: number) {
  const deployment = (await fakeState(request)).deployments.find(
    item => item.resourceId === ids.web && item.revision === number
  );
  expect(deployment, `revision ${number} of web`).toBeDefined();
  return deployment!;
}

test.beforeEach(async ({ request }) => {
  await resetApi(request);
});

test("refuses a wrong password", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/auth\/login$/);
  await page.getByLabel("Email").fill("owner@example.com");
  await page.getByLabel("Password", { exact: true }).fill("not the password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Wrong email or password");
});

test("asks for the second factor, and takes a backup code", async ({ page }) => {
  await page.goto("/auth/login");
  await page.getByLabel("Email").fill("admin@example.com");
  await page.getByLabel("Password", { exact: true }).fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/auth\/two-factor$/);
  await page.getByLabel("Authentication code").fill("000000");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByRole("alert")).toContainText("This code is not valid");
  await page.getByRole("button", { name: "Use a backup code" }).click();
  await page.getByLabel("Backup code").fill("BACKUP-0001");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("button", { name: /signed in as Adam Admin/ })).toBeVisible();
});

test("signs in through an OAuth provider", async ({ page }) => {
  await page.goto("/auth/login");
  await expect(page.getByRole("button", { name: "Continue with NTAuth" })).toBeVisible();
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("button", { name: /signed in as Olivia Owner/ })).toBeVisible();
});

test("an owner without a second factor is sent to set one up when the instance requires it", async ({
  page,
  request,
}) => {
  await request.post(`${apiBaseURL}/__e2e/require-two-factor`);
  await page.goto("/auth/login");
  await page.getByLabel("Email").fill("owner@example.com");
  await page.getByLabel("Password", { exact: true }).fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/auth\/account\?required=1$/);
  await expect(page.getByText("Set up a second factor to continue")).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up" })).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL(/\/auth\/account\?required=1$/);
});

test("a variable changed during a deployment stays pending, then logs and restart", async ({ page, request }) => {
  await signInAs(page, "owner@example.com");
  await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: /signed in as Olivia Owner/ })).toBeVisible();

  // Project, then its web resource.
  await page.getByRole("list", { name: "Projects" }).getByRole("link", { name: /Shop/ }).click();
  await expect(page.getByRole("heading", { name: "Shop", level: 1 })).toBeVisible();
  await page.getByRole("tabpanel").getByRole("list", { name: "Resources" }).getByRole("link", { name: /Web/ }).click();
  await expect(page).toHaveURL(new RegExp(`/resources/${ids.web}`));
  await expect(page.getByRole("heading", { name: "Web", level: 1 })).toBeVisible();
  await expect(page.getByText("Changes pending")).toHaveCount(0);

  // A deployment starts and stays in flight.
  await page.getByRole("button", { name: "Deploy" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Revision 4 queued" })).toBeVisible();
  const history = page.getByRole("list", { name: "Deployment history" });
  await expect(history.getByRole("listitem").first()).toContainText("rev 4");
  await expect(history.getByRole("listitem").first()).toContainText("building");
  const frozen = await revision(request, 4);

  // A variable changes meanwhile: a pending change, for the next deployment only.
  await page.getByRole("tab", { name: "Variables" }).click();
  const variables = page.getByRole("list", { name: "Variables" });
  await expect(variables).toContainText("LOG_LEVEL");
  await expect(variables).toContainText("Secret, never shown");
  await page.getByRole("button", { name: "Edit variables" }).click();
  await page.getByLabel("Value of LOG_LEVEL").fill("debug");
  await expect(page.getByText("Revision 4 is deploying")).toBeVisible();
  await page.getByRole("button", { name: "Save variables" }).click();
  await expect(page.getByText("Saved as a pending change")).toBeVisible();
  await expect(page.getByText("Revision 4 keeps deploying with the configuration it started with")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Changes pending" })).toContainText(
    "Revision 4, deploying now"
  );
  await expect(variables).toContainText("debug");
  await expect(page.locator("body")).not.toContainText("e2e-session-secret");
  expect((await revision(request, 4)).specHash).toBe(frozen.specHash);

  // The deployment in flight kept its configuration; its build log streams live.
  await page.getByRole("tab", { name: "Deployments" }).click();
  await history.getByRole("link", { name: /rev 4/ }).click();
  await expect(page.getByRole("heading", { name: "Revision 4", level: 1 })).toBeVisible();
  await expect(page.getByText(frozen.specHash!.slice(0, 12))).toBeVisible();
  const log = page.getByRole("log", { name: "Deployment logs" });
  await expect(log).toContainText("Building revision 4");
  await expect(log).toContainText("Waiting for the containers to report healthy");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await request.post(`${apiBaseURL}/__e2e/deployments/${frozen.id}/finish`);
  await expect(log).toContainText("Revision 4 is active");
  await expect(page.getByText("active", { exact: true }).first()).toBeVisible();

  // Runtime logs, then a restart from the resource page.
  await page.getByRole("radio", { name: "Runtime" }).click();
  await expect(log).toContainText("Listening on :80");
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Web" }).click();
  await expect(page.getByRole("heading", { name: "Web", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Changes pending" })).toBeVisible();
  await page.getByRole("button", { name: "Restart" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Pending changes are not applied");
  await dialog.getByRole("button", { name: "Restart" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "Restart requested" })).toBeVisible();
  expect((await fakeState(request)).restarts).toEqual([ids.web]);

  await page.getByRole("tab", { name: "Deployments" }).click();
  await history.getByRole("link", { name: /rev 4/ }).click();
  await page.getByRole("radio", { name: "Runtime" }).click();
  await expect(page.getByRole("log", { name: "Deployment logs" })).toContainText("Received SIGTERM, restarting");
});

test("an environment variable changed during a deployment says it is pending (NTA-100)", async ({
  page,
  request,
}, testInfo) => {
  // Web starts revision 4, which stays in flight.
  await request.post(`${apiBaseURL}/api/v1/auth/sign-in/email`, {
    data: { email: "owner@example.com", password: E2E_PASSWORD },
  });
  await request.post(`${apiBaseURL}/api/v1/resources/${ids.web}/deployments`, { data: { trigger: "manual" } });
  const frozen = await revision(request, 4);

  await signInAs(page, "owner@example.com");
  await page.goto(`/environments/${ids.production}`);
  await expect(page.getByRole("heading", { name: "Production", level: 1 })).toBeVisible();
  const variables = page.getByRole("list", { name: "Variables" });
  await expect(variables).toContainText("REGION");
  await page.getByRole("button", { name: "Edit variables" }).click();
  await page.getByLabel("Value of REGION").fill("eu-central");
  await expect(page.getByText("Web is deploying revision 4. It keeps the configuration it started with")).toBeVisible();
  await shot(page, testInfo, "environment-variables-deploying");
  await page.getByRole("button", { name: "Save variables" }).click();
  await expect(page.getByText("Saved as a pending change")).toBeVisible();
  await expect(page.getByText("Web keeps deploying revision 4 with the configuration it started with")).toBeVisible();
  await expect(variables).toContainText("eu-central");
  await shot(page, testInfo, "environment-variables-pending");
  expect((await revision(request, 4)).specHash).toBe(frozen.specHash);

  // Once nothing deploys, editing says nothing about deployments.
  await request.post(`${apiBaseURL}/__e2e/deployments/${frozen.id}/finish`);
  await page.reload();
  await page.getByRole("button", { name: "Edit variables" }).click();
  await expect(page.getByLabel("Value of REGION")).toHaveValue("eu-central");
  await expect(page.getByText(/is deploying/)).toHaveCount(0);
});

test("a viewer sees the same screens without any action", async ({ page, request }) => {
  // The owner deploys and changes a variable through the API, so that there is something to act on.
  await request.post(`${apiBaseURL}/api/v1/auth/sign-in/email`, {
    data: { email: "owner@example.com", password: E2E_PASSWORD },
  });
  await request.post(`${apiBaseURL}/api/v1/resources/${ids.web}/deployments`, { data: { trigger: "manual" } });
  await request.put(`${apiBaseURL}/api/v1/resources/${ids.web}/variables`, {
    data: {
      variables: [
        { key: "LOG_LEVEL", value: "debug" },
        { key: "SESSION_SECRET", isSecret: true },
      ],
    },
  });

  await signInAs(page, "viewer@example.com");
  await expect(page.getByRole("button", { name: /signed in as Vera Viewer/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "New project" })).toHaveCount(0);

  // The API refuses what the UI hides (criterion 6), with the viewer's own session cookie.
  const refused = await page.request.post(`${apiBaseURL}/api/v1/resources/${ids.web}/restart`);
  expect(refused.status()).toBe(403);

  await page.goto(`/resources/${ids.web}`);
  await expect(page.getByRole("heading", { name: "Web", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Changes pending" })).toContainText(
    "Revision 4, deploying now"
  );
  await expect(page.getByRole("list", { name: "Deployment history" })).toContainText("rev 4");
  for (const name of ["Deploy", "Restart", "Stop", "Edit", "Terminal"]) {
    // oxlint-disable-next-line no-await-in-loop -- one assertion per button
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  }

  await page.getByRole("tab", { name: "Variables" }).click();
  await expect(page.getByRole("list", { name: "Variables" })).toContainText("debug");
  await expect(page.getByRole("button", { name: "Edit variables" })).toHaveCount(0);

  await page.getByRole("tab", { name: "Domains" }).click();
  await expect(page.getByRole("list", { name: "Domains" })).toContainText("shop.example.com");
  await expect(page.getByRole("button", { name: "Add a domain" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Actions for/ })).toHaveCount(0);

  await page.getByRole("tab", { name: "Deployments" }).click();
  await page.getByRole("list", { name: "Deployment history" }).getByRole("link", { name: /rev 4/ }).click();
  await expect(page.getByRole("heading", { name: "Revision 4", level: 1 })).toBeVisible();
  await expect(page.getByRole("log", { name: "Deployment logs" })).toContainText("Building revision 4");
  await expect(page.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await page.goto(`/deployments/${ids.deployment1}`);
  await expect(page.getByRole("heading", { name: "Revision 1", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Roll back to this revision" })).toHaveCount(0);
});
