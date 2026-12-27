// The criteria of spec M4 4.6 in the browser, one test each, in order (criterion 9, non-regression,
// is run by tests/m4/run.ts itself). Each test titled `[n] ...` is one verdict of the report; its
// evidence lines go through `evidence(n, ...)`. The tests share accounts and ids through a file
// (support/state.ts): Playwright restarts its worker after a failure and the next criteria go on.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { docker, evidence, github, node2, oidc, partial } from "./support/control";
import { hardenBrowser, hardenPage, retryOnNetworkChange } from "./support/network";
import { runState, share, shared } from "./support/state";
import {
  accountMenu,
  apiUrl,
  freshCode,
  ownerContext,
  saveOwnerSession,
  signInWithPassword,
  signOut,
  sleep,
} from "./support/ui";

const state = runState();

// Navigations replay a net::ERR_NETWORK_CHANGED, and only that (support/network.ts).
test.beforeEach(({ browser, page }) => {
  hardenBrowser(browser);
  hardenPage(page);
});

test("[1] Clean install by install.sh: the owner comes from the bootstrap link, public sign-up is off", async ({
  page,
}) => {
  const owner = {
    name: "Olive Owner",
    email: "owner@m4.example.com",
    password: randomBytes(18).toString("base64url"),
  };
  share({ owner });
  evidence(1, `install.sh --yes printed the bootstrap link ${state.webUrl}/auth/bootstrap#token=<64 hex>`);

  const config = await page.request.get(apiUrl("/auth-config"));
  expect(config.status()).toBe(200);
  const before = (await config.json()) as { bootstrapRequired: boolean; registrationEnabled: boolean };
  expect(before.bootstrapRequired).toBe(true);
  evidence(1, `GET /auth-config before the bootstrap: bootstrapRequired ${before.bootstrapRequired}`);

  await page.goto(state.bootstrapUrl);
  await expect(page.getByRole("heading", { name: "Create the owner account" })).toBeVisible();
  // The token is read from the fragment, then removed from the address bar.
  await expect(page).not.toHaveURL(/token=/);
  await page.getByLabel("Name").fill(owner.name);
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password", { exact: true }).fill(owner.password);
  await page.getByLabel("Confirm the password").fill(owner.password);
  await page.getByRole("button", { name: "Create the owner account" }).click();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(accountMenu(page)).toHaveAccessibleName(new RegExp(owner.name));
  await page.screenshot({ path: `${state.artifacts}/criterion-1-owner.png` });
  evidence(1, `the bootstrap page created ${owner.email} and signed it in (screenshot criterion-1-owner.png)`);

  const me = (await (await page.request.get(apiUrl("/users/me"))).json()) as { roles?: string[]; kind?: string };
  expect(JSON.stringify(me)).toContain("owner");
  evidence(1, `GET /users/me with the session: ${JSON.stringify({ kind: me.kind, roles: me.roles })}`);
  await saveOwnerSession(page);

  const after = (await (await page.request.get(apiUrl("/auth-config"))).json()) as {
    bootstrapRequired: boolean;
    registrationEnabled: boolean;
  };
  expect(after).toMatchObject({ bootstrapRequired: false, registrationEnabled: false });
  evidence(1, `GET /auth-config after: bootstrapRequired false, registrationEnabled false`);

  // The link works once.
  const again = await page.context().browser()?.newContext({ ignoreHTTPSErrors: true });
  if (!again) throw new Error("no browser");
  const second = await again.newPage();
  await second.goto(state.bootstrapUrl);
  await expect(second.getByText("This instance already has an owner")).toBeVisible();
  const replay = await second.request.post(apiUrl("/bootstrap"), {
    data: {
      token: new URL(state.bootstrapUrl).hash.replace(/^#token=/, ""),
      name: "Mallory",
      email: "mallory@m4.example.com",
      password: randomBytes(18).toString("base64url"),
    },
  });
  expect(replay.status()).toBeGreaterThanOrEqual(400);
  evidence(
    1,
    `the link opened again shows "This instance already has an owner"; POST /bootstrap again: ${replay.status()}`
  );

  // Public sign-up is off: the sign-up page is refused, and so is an unknown OIDC account.
  await second.goto("/auth/signup");
  await second.getByLabel("Name").fill("Mallory");
  await second.getByLabel("Email").fill("mallory@m4.example.com");
  await second.getByLabel("Password").fill(randomBytes(18).toString("base64url"));
  await second.getByRole("button", { name: "Create the account" }).click();
  await expect(second.getByRole("alert")).toBeVisible();
  evidence(1, `sign-up of mallory@m4.example.com refused: "${(await second.getByRole("alert").innerText()).trim()}"`);

  await oidc.signInAs({ sub: "mallory", email: "mallory@m4.example.com", name: "Mallory" });
  await second.goto("/auth/login");
  await second.getByRole("button", { name: "Continue with NTAuth" }).click();
  await expect(second).toHaveURL(/\/auth\/login/);
  await expect(accountMenu(second)).toHaveCount(0);
  evidence(1, `an unknown NTAuth account is not signed up: back on ${new URL(second.url()).pathname}`);
  await second.screenshot({ path: `${state.artifacts}/criterion-1-signup-refused.png` });
  await again.close();
});

test("[2] Sign-in by email and password with TOTP, then by GitHub OAuth (fake) and by generic OIDC", async ({
  browser,
}) => {
  const { owner } = shared();
  if (!owner) throw new Error("criterion 1 created no owner");
  const context = await browser.newContext({ storageState: shared().ownerStorage });
  const page = await context.newPage();

  // Turn TOTP on from the account page, with the secret it shows.
  await page.goto("/auth/account");
  await expect(page.getByRole("heading", { name: "Sign-in and security" })).toBeVisible();
  await page.getByLabel("Your password").fill(owner.password);
  await page.getByRole("button", { name: "Set up" }).click();
  const setupLink = await page.getByRole("link", { name: "the setup link" }).getAttribute("href");
  const secret = new URL(setupLink ?? "otpauth://totp/x").searchParams.get("secret");
  expect(secret).toBeTruthy();
  share({ owner: { ...owner, totpSecret: secret ?? "" } });
  await page.getByLabel("Code from the app").fill(await freshCode(secret ?? ""));
  await page.getByRole("button", { name: "Turn on" }).click();
  await expect(page.getByRole("list", { name: "Backup codes" })).toBeVisible();
  await expect(page.getByText("On", { exact: true })).toBeVisible();
  evidence(2, "TOTP turned on from /auth/account with the code computed (WebCrypto) from the secret shown");

  await signOut(page);
  await signInWithPassword(page, { ...owner, totpSecret: secret ?? "" });
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await page.screenshot({ path: `${state.artifacts}/criterion-2-totp.png` });
  evidence(2, "email and password asked for the TOTP code at /auth/two-factor, then signed the owner in");

  // The same owner through the fake GitHub OAuth endpoints and the generic OIDC provider (NTAuth).
  for (const provider of ["GitHub", "NTAuth"]) {
    // oxlint-disable-next-line no-await-in-loop -- one provider after the other in one browser
    await signOut(page);
    // oxlint-disable-next-line no-await-in-loop
    await oidc.signInAs({
      sub: `owner-${provider.toLowerCase()}`,
      email: owner.email,
      name: owner.name,
      login: "olive",
    });
    // oxlint-disable-next-line no-await-in-loop
    await page.getByRole("button", { name: `Continue with ${provider}` }).click();
    // NTA-110: the owner has TOTP, so the provider alone does not sign it in.
    // oxlint-disable-next-line no-await-in-loop
    await expect(page).toHaveURL(/\/auth\/two-factor/);
    // oxlint-disable-next-line no-await-in-loop
    await page.getByLabel("Authentication code").fill(await freshCode(secret ?? ""));
    // oxlint-disable-next-line no-await-in-loop
    await page.getByRole("button", { name: "Verify" }).click();
    // oxlint-disable-next-line no-await-in-loop
    await expect(accountMenu(page)).toHaveAccessibleName(new RegExp(owner.name));
    // oxlint-disable-next-line no-await-in-loop
    await page.screenshot({ path: `${state.artifacts}/criterion-2-${provider.toLowerCase()}.png` });
    evidence(2, `"Continue with ${provider}" asked for the TOTP code, then signed ${owner.email} in`);
  }
  const endpoints = await oidc.authorizations();
  expect(endpoints).toContain("github");
  expect(endpoints).toContain("oidc");
  evidence(2, `authorizations received by the fake provider: ${endpoints.join(", ")}`);
  // Signing out revokes a session: the one the next criteria use is the last one, kept open.
  await saveOwnerSession(page);
  await context.close();
});

// --- NTA-73: servers, GitHub, production ---------------------------------------------------------

/** The sample app of the fake repository, changed to echo its variables and log each request. */
const SERVER_TS = `// Sample app of the M4 acceptance: echoes the variables under test and logs each request.
const port = Number(process.env.PORT ?? 3000);

Bun.serve({
  port,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return new Response("ok\\n");
    console.info(\`request \${pathname}\`);
    return Response.json({
      app: "sample-app",
      deployment: process.env.ACORN_DEPLOYMENT_ID ?? null,
      greeting: process.env.GREETING ?? null,
      color: process.env.COLOR ?? null,
      previewUrl: process.env.PREVIEW_URL ?? null,
    });
  },
});

console.info(\`sample-app listening on \${port}\`);
`;

const productionHost = () => `api-production-shop.${state.baseDomain}`;
const appUrl = (host: string, path = "/") => `https://${host}:${state.edgeHttpsPort}${path}`;

interface AppAnswer {
  deployment: string | null;
  greeting: string | null;
  color: string | null;
  previewUrl: string | null;
}

/** The GitHub deployment of a commit in a GitHub environment, once `success` (a failure stops). */
async function githubDeploymentOf(environment: string, sha: string, timeout = 8 * 60_000) {
  const deadline = Date.now() + timeout;
  let last = "none";
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling GitHub's record
    const found = (await github.deployments(environment)).findLast(item => item.sha === sha);
    last = found ? found.states.join(" > ") : "none";
    if (found?.states.at(-1) === "success") return found;
    if (found && ["failure", "error"].includes(found.states.at(-1) ?? ""))
      throw new Error(`GitHub deployment ${found.id} of ${environment} ended ${last}`);
    // oxlint-disable-next-line no-await-in-loop
    await sleep(3000);
  }
  throw new Error(`no successful GitHub deployment of ${environment} for ${sha.slice(0, 7)} (last: ${last})`);
}

test("[3] From the UI: a server goes online, the GitHub App is set up and a repository linked, a push on main deploys production, GitHub status success", async ({
  browser,
}) => {
  const context = await ownerContext(browser);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: state.webUrl });
  const page = await context.newPage();

  // A server: the join command shown once, copied from the UI, run on node 2.
  await page.goto("/servers");
  await page.getByRole("button", { name: "Add server" }).click();
  const addServer = page.getByRole("dialog", { name: "Add a server" });
  await addServer.locator("#server-slug").fill("node-2");
  await addServer.locator("#server-name").fill("Node 2");
  await addServer.locator("#server-domain").fill("node-2.m4.localhost");
  await addServer.getByRole("button", { name: "Add server" }).click();
  const joinDialog = page.getByRole("dialog", { name: "Join Node 2" });
  await joinDialog.getByRole("button", { name: "Copy join command" }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const shown = await joinDialog.getByTestId("one-time-secret").innerText();
  expect(copied.trim()).toBe(shown.trim());
  expect(copied).toContain("ACORN_JOIN_TOKEN=");
  evidence(3, "Add server: the join command is shown once, copied with the Copy button (clipboard = text shown)");
  evidence(3, await node2.join(copied));
  const status = joinDialog.locator("p[aria-live=polite]").filter({ hasText: "Status" });
  await expect(status).toContainText("pending");
  await expect(status).toContainText("online", { timeout: 120_000 });
  await page.screenshot({ path: `${state.artifacts}/criterion-3-server-online.png` });
  await joinDialog.getByRole("button", { name: "Done" }).click();
  await page
    .getByRole("list", { name: "Servers" })
    .getByRole("link", { name: /Node 2/ })
    .click();
  await expect(page.getByRole("heading", { name: "Node 2", level: 1 })).toBeVisible();
  await expect(page.getByText("online").first()).toBeVisible();
  share({ nodeServerId: page.url().split("/").at(-1) });
  evidence(3, "node-2 went from pending to online in the dialog (polled every 3 s) and on /servers/:id");

  // The GitHub App through the manifest flow, then its installation on GitHub's side.
  await page.goto("/git");
  await page.locator("#app-name").fill("NTAcorn M4");
  const blocked = page.waitForEvent("console", {
    predicate: message => /form-action|Content Security Policy/i.test(message.text()),
    timeout: 15_000,
  });
  await page.getByRole("button", { name: "Create the App on GitHub" }).click();
  const violation = await blocked.then(message => message.text()).catch(() => "");
  // Signalled deviation (docs/acceptance-m4.md): the CSP allows https://github.com only, so the
  // post to the fake GitHub's origin needs a context that bypasses it. The flow is otherwise the UI's.
  evidence(
    3,
    violation
      ? `deviation, signalled: the web CSP (form-action 'self' https://github.com) blocks the manifest post to ${state.githubUrl}; the manifest step runs in a context with bypassCSP`
      : "the manifest form was not blocked by the CSP"
  );
  const manifestContext = await browser.newContext({
    storageState: await context.storageState(),
    bypassCSP: true,
    ignoreHTTPSErrors: true,
  });
  const manifestPage = await manifestContext.newPage();
  await manifestPage.goto("/git");
  await manifestPage.locator("#app-name").fill("NTAcorn M4");
  await manifestPage.getByRole("button", { name: "Create the App on GitHub" }).click();
  await expect(manifestPage).toHaveURL(/\/git\/callback/);
  await expect(manifestPage.getByText(/The App .+ is configured/)).toBeVisible();
  await manifestPage.screenshot({ path: `${state.artifacts}/criterion-3-github-app.png` });
  await manifestContext.close();
  const app = await github.app();
  expect(app).toBeTruthy();
  evidence(3, `manifest posted to the fake GitHub, /git/callback stored the App ${app?.slug} (id ${app?.id})`);
  expect((await github.install()).status).toBe(202);
  const repository = await github.repository();
  await page.goto("/git");
  await expect(page.getByRole("list", { name: "Repositories of acme" })).toContainText(repository.fullName);
  evidence(3, `installation webhook accepted: /git lists ${repository.fullName}`);

  // A project, its production resource from the repository, a secret and a plain variable.
  await page.goto("/");
  await page.getByRole("button", { name: "New project" }).first().click();
  const newProject = page.getByRole("dialog", { name: "New project" });
  await newProject.getByLabel("Name").fill("Shop");
  await expect(newProject.getByLabel("Slug")).toHaveValue("shop");
  await newProject.getByRole("button", { name: "Create the project" }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}/);
  const projectId = page.url().split("/").at(-1)?.split("?")[0] ?? "";
  share({ projectId, projectSlug: "shop" });

  await page.getByRole("button", { name: "New resource" }).click();
  const newResource = page.getByRole("dialog", { name: "New resource" });
  await newResource.getByLabel("Name").fill("api");
  await newResource.getByRole("radio", { name: "Git repository" }).click();
  await newResource.getByLabel("Repository URL").fill(repository.cloneUrl);
  await newResource.getByLabel("Branch or tag").fill("main");
  await newResource.getByLabel("HTTP port").fill("3000");
  await newResource.getByRole("button", { name: "Create the resource" }).click();
  await expect(page).toHaveURL(/\/resources\/[0-9a-f-]{36}/);
  const resourceId = page.url().split("/").at(-1)?.split("?")[0] ?? "";
  share({ resourceId, resourceSlug: "api" });
  evidence(3, `project shop and resource api (Git, port 3000) created in production from the UI`);

  await page.goto(`/git/resources/${resourceId}`);
  await page.getByRole("button", { name: "Link" }).click();
  const link = page.getByRole("dialog", { name: "Link api to a repository" });
  await link.locator(`#link-repo-${resourceId}`).selectOption({ label: `${repository.fullName} (private)` });
  await link.getByRole("button", { name: "Link repository" }).click();
  await expect(page.getByRole("link", { name: repository.fullName })).toBeVisible();
  await page.getByRole("button", { name: "Add trigger" }).click();
  const trigger = page.getByRole("dialog", { name: "Add a trigger" });
  await trigger.locator("#trigger-kind").selectOption({ label: "Branch" });
  await trigger.locator("#trigger-pattern").fill("main");
  await expect(trigger.getByLabel("Wait for the CI to pass")).toBeChecked();
  await trigger.getByRole("button", { name: "Add trigger" }).click();
  await expect(page.getByRole("list", { name: "Triggers" })).toContainText("waits for the CI");
  evidence(3, `api linked to ${repository.fullName}, trigger branch main waiting for the CI`);

  const greeting = `hello-${randomBytes(6).toString("hex")}`;
  share({ greeting });
  await page.goto("/");
  await page.getByRole("link", { name: /Shop/ }).click();
  await page.getByRole("link", { name: "Variables and settings" }).first().click();
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}/);
  share({ productionId: page.url().split("/").at(-1)?.split("?")[0] ?? "" });
  await setVariables(page, [
    { key: "GREETING", value: greeting, secret: true },
    { key: "COLOR", value: "blue" },
  ]);
  const variables = page.getByRole("list", { name: "Variables" });
  await expect(variables).toContainText("Secret, never shown");
  await expect(variables).not.toContainText(greeting);
  await page.screenshot({ path: `${state.artifacts}/criterion-3-variables.png` });
  evidence(3, "production variables: GREETING secret (shown masked, value never in the page), COLOR=blue");

  // A push on main with its CI: the trigger deploys production and reports to GitHub.
  const pushed = await github.push("main", { "server.ts": SERVER_TS }, "Echo the variables");
  expect(pushed.status).toBe(202);
  await github.ci(pushed.sha, "success");
  const deployment = await githubDeploymentOf("production", pushed.sha);
  evidence(
    3,
    `GitHub deployment ${deployment.id} of production on ${pushed.sha.slice(0, 7)}: ${deployment.states.join(" > ")}, ${deployment.environmentUrl ?? "no URL"}`
  );
  const answer = (await (await page.request.get(appUrl(productionHost()))).json()) as AppAnswer;
  expect(answer.greeting).toBe(greeting);
  expect(answer.color).toBe("blue");
  evidence(3, `https://${productionHost()} answers deployment ${answer.deployment} with the secret and COLOR=blue`);
  await page.goto(`/resources/${resourceId}`);
  await expect(page.getByRole("heading", { name: "api", level: 1 })).toBeVisible();
  await expect(page.getByRole("list", { name: "Deployment history" })).toContainText("active");
  await page.screenshot({ path: `${state.artifacts}/criterion-3-deployed.png` });
  await context.close();
});

/** Edit variables on an environment or resource page: adds or changes each key, then saves. */
async function setVariables(
  page: Page,
  items: { key: string; value: string; secret?: boolean }[],
  expectPending = false
): Promise<void> {
  await page.getByRole("button", { name: "Edit variables" }).click();
  const editing = page.getByRole("list", { name: "Variables being edited" });
  await expect(editing).toBeVisible();
  /** The row whose name is `key` (an empty name: a free row), by the inputs' values. */
  const rowOf = async (key: string) => {
    const rows = await editing.getByRole("listitem").all();
    for (const row of rows)
      // oxlint-disable-next-line no-await-in-loop -- the first match wins
      if ((await row.getByLabel("Name").inputValue()) === key) return row;
    return undefined;
  };
  for (const item of items) {
    // oxlint-disable-next-line no-await-in-loop -- rows are filled one after the other
    let row = await rowOf(item.key);
    if (row) {
      // oxlint-disable-next-line no-await-in-loop
      await row.getByLabel(`Value of ${item.key}`).fill(item.value);
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop
    row = await rowOf("");
    if (!row) {
      // oxlint-disable-next-line no-await-in-loop
      await page.getByRole("button", { name: "Add a variable" }).click();
      row = editing.getByRole("listitem").last();
    }
    // oxlint-disable-next-line no-await-in-loop
    await row.getByLabel("Name").fill(item.key);
    // oxlint-disable-next-line no-await-in-loop
    if (item.secret) await row.getByRole("checkbox", { name: "Secret" }).click();
    // oxlint-disable-next-line no-await-in-loop
    await row.getByLabel(`Value of ${item.key}`).fill(item.value);
  }
  await page.getByRole("button", { name: "Save variables" }).click();
  if (expectPending) await expect(page.getByText("Saved as a pending change")).toBeVisible();
  else await expect(page.getByRole("status").filter({ hasText: "Variables saved" })).toBeVisible();
}

test("[4] A pull request gives a preview with basic auth, its URL in the GitHub status", async ({ browser }) => {
  const { projectId } = shared();
  if (!projectId) throw new Error("criterion 3 created no project");
  const context = await ownerContext(browser);
  const page = await context.newPage();
  const password = randomBytes(12).toString("base64url");
  share({ previewPassword: password });

  await page.goto(`/previews/${projectId}`);
  await page.getByRole("button", { name: "Edit policy" }).click();
  const policy = page.getByRole("dialog", { name: "Preview policy" });
  await policy.getByLabel("Create a preview for each pull request").check();
  await policy.getByLabel("Protect the preview URLs with a password").check();
  await policy.locator("#policy-user").fill("preview");
  await policy.locator("#policy-password").fill(password);
  await policy.getByRole("button", { name: "Save policy" }).click();
  const shownPolicy = page.locator("dl[aria-label='Preview policy']");
  await expect(shownPolicy).toContainText("Enabled");
  await expect(shownPolicy).toContainText("user preview");
  evidence(4, "preview policy enabled from /previews/:projectId with basic auth user preview");

  const branch = "feature/m4-preview";
  const pushed = await github.push(branch, { "PREVIEW.md": "A change under review.\n" }, "Change under review");
  expect((await github.pullRequest({ action: "opened", number: 1, headRef: branch, headSha: pushed.sha })).status).toBe(
    202
  );
  await github.ci(pushed.sha, "success");
  const deployment = await githubDeploymentOf("preview/pr-1", pushed.sha);
  const url = deployment.environmentUrl ?? "";
  expect(url).toMatch(/^https:\/\/api-pr-1-shop\./);
  expect(deployment.transient).toBe(true);
  evidence(4, `GitHub deployment preview/pr-1 (transient): ${deployment.states.join(" > ")}, environment_url ${url}`);

  const host = new URL(url).hostname;
  share({ previewHost: host });
  const anonymous = await page.request.get(appUrl(host), { failOnStatusCode: false });
  expect(anonymous.status()).toBe(401);
  const authorization = `Basic ${Buffer.from(`preview:${password}`).toString("base64")}`;
  const allowed = await page.request.get(appUrl(host), { headers: { authorization } });
  expect(allowed.status()).toBe(200);
  const answer = (await allowed.json()) as AppAnswer;
  evidence(4, `${host}: 401 without credentials, 200 with preview:<password>, PREVIEW_URL=${answer.previewUrl}`);

  await page.reload();
  const previews = page.getByRole("list", { name: "Previews" });
  await expect(previews).toContainText("PR #1");
  await expect(previews).toContainText("active");
  await expect(previews.getByRole("link", { name: new RegExp(host.replaceAll(".", "\\.")) })).toBeVisible();
  await page.screenshot({ path: `${state.artifacts}/criterion-4-preview.png` });
  evidence(4, "/previews/:projectId lists PR #1 active with its URL");
  await context.close();
});

/** The id and start time of the production container of `api`, seen from the installed host. */
async function productionContainer(): Promise<{ id: string; startedAt: string }> {
  const { resourceId } = shared();
  const listed = await docker("host", "ps", "-q", "--filter", `label=re.neotamia.acorn.resource=${resourceId}`);
  const id = listed.stdout.trim().split("\n")[0] ?? "";
  if (!id) throw new Error(`no container labelled with the resource ${resourceId}`);
  const inspected = await docker("host", "inspect", "--format", "{{.State.StartedAt}}", id);
  return { id, startedAt: inspected.stdout.trim() };
}

test("[5] Live logs, restart and terminal (admin) from the UI", async ({ browser }) => {
  const { resourceId } = shared();
  if (!resourceId) throw new Error("criterion 3 created no resource");
  const context = await ownerContext(browser);
  const page = await context.newPage();

  // Live logs: the runtime stream of the active deployment shows a request made while it is open.
  await page.goto(`/resources/${resourceId}`);
  await page.getByRole("list", { name: "Deployment history" }).getByRole("link").first().click();
  await expect(page).toHaveURL(/\/deployments\//);
  await page.getByRole("radio", { name: "Runtime" }).click();
  const logs = page.getByRole("log", { name: "Deployment logs" });
  await expect(logs).toContainText("sample-app listening on 3000");
  await expect(page.getByRole("status").filter({ hasText: "Live" })).toBeVisible();
  const marker = `/live-${randomBytes(4).toString("hex")}`;
  await page.request.get(appUrl(productionHost(), marker));
  await expect(logs).toContainText(`request ${marker}`);
  await page.screenshot({ path: `${state.artifacts}/criterion-5-live-logs.png` });
  evidence(5, `runtime logs followed live: "request ${marker}" appeared after the request was made`);

  // Restart: a new start of the same resource. A restart replayed after a network change at most
  // restarts it twice.
  const before = await productionContainer();
  await retryOnNetworkChange(page, "restart", async () => {
    await page.goto(`/resources/${resourceId}`);
    await page.getByRole("button", { name: "Restart" }).click();
    await page
      .getByRole("alertdialog", { name: "Restart this resource?" })
      .getByRole("button", { name: "Restart" })
      .click();
    // The API answers once the agent restarted the containers, a long request that the browser may
    // lose while the edge reloads (the dialog then says the API cannot be reached). Either way the
    // proof is the container's new start time, checked right after.
    const requested = page.getByRole("status").filter({ hasText: "Restart requested" });
    const lost = page
      .getByRole("alertdialog", { name: "Restart this resource?" })
      .getByText("The API cannot be reached");
    await expect(requested.or(lost)).toBeVisible({ timeout: 90_000 });
    if (await lost.isVisible()) {
      test.info().annotations.push({ type: "note", description: "restart: the browser lost the API response" });
    }
  });
  await expect
    .poll(async () => (await productionContainer()).startedAt, { timeout: 120_000 })
    .not.toBe(before.startedAt);
  await expect
    .poll(async () => (await page.request.get(appUrl(productionHost()), { failOnStatusCode: false })).status(), {
      timeout: 60_000,
    })
    .toBe(200);
  evidence(
    5,
    `Restart: container started at ${before.startedAt}, then at ${(await productionContainer()).startedAt}, the app answers again`
  );

  // Terminal (admin): from the command palette, a shell in the production container.
  const dialog = page.getByRole("dialog", { name: "Terminal: api" });
  await retryOnNetworkChange(page, "terminal", async () => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
    await page.getByRole("button", { name: /Search/ }).click();
    await page.getByRole("combobox", { name: "Search commands" }).fill("terminal api");
    await page.getByRole("option", { name: /Open a terminal in api.*Production/ }).click();
    await expect(dialog.getByTestId("terminal-status")).toContainText("Connected to api.");
  });
  await dialog.locator(".xterm-helper-textarea").pressSequentially("echo m4-$((6*7)) && id -u\n", { delay: 20 });
  await expect(dialog.locator(".xterm-rows")).toContainText("m4-42");
  await page.screenshot({ path: `${state.artifacts}/criterion-5-terminal.png` });
  evidence(5, "palette > Open a terminal in api: Connected, `echo m4-$((6*7))` printed m4-42 in xterm.js");
  await dialog.getByRole("button", { name: "Close" }).click();
  await context.close();
});

// --- Permissions ----------------------------------------------------------------------------------

/** Invites `email` as a member with one project role, and returns the link shown once. */
async function invite(page: Page, email: string, role: "Viewer" | "Deployer", previewsOnly = false): Promise<string> {
  await page.goto("/users/invitations");
  await page.getByRole("button", { name: "Invite" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite someone" });
  await dialog.locator("#invite-email").fill(email);
  await dialog.locator("#invite-role").selectOption({ label: "Member" });
  await dialog.getByRole("button", { name: "Add a project" }).click();
  await dialog.locator("#invite-project-0").selectOption({ label: "Shop" });
  await dialog.locator("#invite-role-0").selectOption({ label: role });
  if (previewsOnly) await dialog.getByLabel("previews only").check();
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  const created = page.getByRole("dialog", { name: `Invitation for ${email}` });
  const link = (await created.getByTestId("one-time-secret").innerText()).trim();
  await created.getByRole("button", { name: "Done" }).click();
  return link;
}

/** Opens an invitation link in a fresh browser and creates the account from it. */
async function acceptInvitation(browser: Browser, link: string, name: string): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto(link);
  await expect(page.getByText("Create your account")).toBeVisible();
  await page.locator("#name").fill(name);
  await page.locator("#password").fill(randomBytes(18).toString("base64url"));
  await page.getByRole("button", { name: "Create the account and join" }).click();
  await expect(accountMenu(page)).toBeVisible();
  await page.close();
  return context;
}

/** Buttons that act: none of them may show to a viewer. */
const ACTION_BUTTONS = [
  "New project",
  "Edit",
  "New environment",
  "New resource",
  "Deploy",
  "Restart",
  "Stop",
  "Edit variables",
  "Add a domain",
  "Add server",
  "Edit policy",
  "Invite",
  "Link",
  "Add trigger",
  "Create the App on GitHub",
  "Remove App",
];

/** Waits until the page knows the user's rights (useCan is false while GET /users/me loads). */
async function settled(page: Page, path: string): Promise<void> {
  const me = page.waitForResponse(response => response.url().endsWith("/api/v1/users/me"), { timeout: 15_000 });
  await page.goto(path);
  await me.catch(() => undefined);
  await page.waitForLoadState("networkidle").catch(() => undefined);
}

test("[6] A viewer sees no action button, the API refuses with 403 and the audit records it; a deployer limited to previews cannot deploy production", async ({
  browser,
}) => {
  const { projectId, productionId, resourceId, previewHost } = shared();
  if (!projectId || !productionId || !resourceId) throw new Error("criterion 3 created no project");
  const owner = await ownerContext(browser);
  const ownerPage = await owner.newPage();

  const viewerLink = await invite(ownerPage, "viewer@m4.example.com", "Viewer");
  evidence(6, "invitation of viewer@m4.example.com (member, Viewer on Shop) from /users/invitations, link shown once");
  const viewer = await acceptInvitation(browser, viewerLink, "Vera Viewer");
  const page = await viewer.newPage();
  const me = (await (await page.request.get(apiUrl("/users/me"))).json()) as { userId?: string; subject?: string };
  evidence(6, `viewer signed up from the link: ${JSON.stringify(me)}`);

  const pages = [
    "/",
    `/projects/${projectId}`,
    `/environments/${productionId}`,
    `/resources/${resourceId}`,
    "/servers",
    "/git",
    `/git/resources/${resourceId}`,
    `/previews/${projectId}`,
    "/users/invitations",
  ];
  for (const path of pages) {
    // oxlint-disable-next-line no-await-in-loop -- one page after the other
    await settled(page, path);
    for (const name of ACTION_BUTTONS)
      // oxlint-disable-next-line no-await-in-loop
      await expect(page.getByRole("button", { name, exact: true }), `${name} on ${path}`).toHaveCount(0);
  }
  await settled(page, `/resources/${resourceId}`);
  await expect(page.getByRole("heading", { name: "api", level: 1 })).toBeVisible();
  await page.screenshot({ path: `${state.artifacts}/criterion-6-viewer.png` });
  evidence(6, `no action button (${ACTION_BUTTONS.length} names) on ${pages.length} pages for the viewer`);

  // The control: the owner sees them on the same resource page.
  await settled(ownerPage, `/resources/${resourceId}`);
  await expect(ownerPage.getByRole("button", { name: "Deploy", exact: true })).toBeVisible();

  const refused = [
    ["POST", `/resources/${resourceId}/deployments`, {}],
    ["POST", `/resources/${resourceId}/restart`, {}],
    ["POST", "/projects", { slug: "viewer-project", name: "Viewer project" }],
    ["POST", `/resources/${resourceId}/terminal`, {}],
  ] as const;
  for (const [method, path, data] of refused) {
    // oxlint-disable-next-line no-await-in-loop
    const response = await page.request.fetch(apiUrl(path), { method, data, failOnStatusCode: false });
    expect(response.status(), `${method} ${path}`).toBe(403);
    // oxlint-disable-next-line no-await-in-loop
    const body = (await response.json()) as { code?: string };
    evidence(6, `viewer ${method} ${path}: ${response.status()} ${body.code}`);
  }

  await settled(ownerPage, "/settings/audit?action=authz.denied");
  const events = ownerPage.getByRole("list", { name: "Audit events" });
  await expect(events).toContainText("authz.denied");
  await expect(events).toContainText("denied");
  const denied = (await events.innerText()).split("\n").filter(line => line.includes(me.userId ?? me.subject ?? "-"));
  await ownerPage.screenshot({ path: `${state.artifacts}/criterion-6-audit.png` });
  evidence(6, `/settings/audit?action=authz.denied lists the refusals (${denied.length} lines naming the viewer)`);

  // A deployer limited to previews (ABAC): production refused, the preview allowed.
  const deployerLink = await invite(ownerPage, "deployer@m4.example.com", "Deployer", true);
  const deployer = await acceptInvitation(browser, deployerLink, "Dora Deployer");
  const deployerPage = await deployer.newPage();
  evidence(6, "invitation of deployer@m4.example.com (Deployer on Shop, previews only), accepted");
  await settled(deployerPage, `/resources/${resourceId}`);
  await expect(deployerPage.getByRole("heading", { name: "api", level: 1 })).toBeVisible();
  await expect(deployerPage.getByRole("button", { name: "Deploy", exact: true })).toHaveCount(0);
  const production = await deployerPage.request.post(apiUrl(`/resources/${resourceId}/deployments`), {
    data: {},
    failOnStatusCode: false,
  });
  expect(production.status()).toBe(403);
  evidence(6, `deployer: no Deploy button on production, POST deploy on production: ${production.status()}`);

  if (previewHost) {
    const previewResource = await previewResourceId(deployerPage);
    await settled(deployerPage, `/resources/${previewResource}`);
    await expect(deployerPage.getByRole("button", { name: "Deploy", exact: true })).toBeVisible();
    const preview = await deployerPage.request.post(apiUrl(`/resources/${previewResource}/deployments`), {
      data: {},
      failOnStatusCode: false,
    });
    expect(preview.status()).toBeLessThan(300);
    evidence(6, `deployer: Deploy shown on the pr-1 preview, POST deploy there: ${preview.status()}`);
  } else partial("no preview from criterion 4: the deployer's allowed side was not checked");
  await deployerPage.screenshot({ path: `${state.artifacts}/criterion-6-deployer.png` });
  await Promise.all([owner.close(), viewer.close(), deployer.close()]);
});

/** The `api` resource of the pr-1 preview environment, through the API as the given user sees it. */
async function previewResourceId(page: Page): Promise<string> {
  const { projectId } = shared();
  const environments = (await (await page.request.get(apiUrl(`/projects/${projectId}/environments`))).json()) as {
    items: { id: string; slug: string }[];
  };
  const preview = environments.items.find(item => item.slug === "pr-1");
  if (!preview) throw new Error("no pr-1 environment");
  const resources = (await (await page.request.get(apiUrl(`/environments/${preview.id}/resources`))).json()) as {
    items: { id: string; slug: string }[];
  };
  const resource = resources.items.find(item => item.slug === "api");
  if (!resource) throw new Error("no api resource in pr-1");
  return resource.id;
}

// --- NTA-44 ---------------------------------------------------------------------------------------

test("[7] NTA-44: a variable changed during a deployment becomes a pending change, the running deployment is not altered", async ({
  browser,
}) => {
  const { resourceId } = shared();
  if (!resourceId) throw new Error("criterion 3 created no production resource");
  const context = await ownerContext(browser);
  const page = await context.newPage();

  // A slow build in the background: a push on main whose image build sleeps.
  const dockerfile = readFileSync(join(import.meta.dirname, "../../fixtures/sample-app/Dockerfile"), "utf8");
  const slow = dockerfile.replace("CMD [", 'RUN sleep 45 && echo "slow build of the M4 acceptance"\nCMD [');
  const pushed = await github.push("main", { Dockerfile: slow }, "A slow build");
  await github.ci(pushed.sha, "success");
  let live: Awaited<ReturnType<typeof github.deployments>>[number] | undefined;
  await expect
    .poll(
      async () => {
        live = (await github.deployments("production")).findLast(item => item.sha === pushed.sha);
        return live?.states.at(-1);
      },
      { timeout: 120_000 }
    )
    .toBe("in_progress");
  const deploymentId = (live?.payload as { deploymentId?: string } | undefined)?.deploymentId;
  if (!deploymentId) throw new Error("the GitHub deployment names no NTAcorn deployment");
  await page.goto(`/deployments/${deploymentId}`);
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toContainText("Revision");
  const statusDuring = (
    await page
      .locator("h1 + *")
      .first()
      .innerText()
      .catch(() => "")
  ).trim();
  evidence(
    7,
    `push ${pushed.sha.slice(0, 7)} on main started deployment ${deploymentId} in the background (${statusDuring || "live"})`
  );

  // While it builds: COLOR changes in the UI, as a variable of the resource (it wins over the
  // environment's). The resource page knows the live revision and says what happens to the change.
  await page.goto(`/resources/${resourceId}`);
  await page.getByRole("tab", { name: "Variables" }).click();
  await page.getByRole("button", { name: "Edit variables" }).click();
  await expect(page.getByText(/Revision \d+ is deploying/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await setVariables(page, [{ key: "COLOR", value: "green" }], true);
  await page.screenshot({ path: `${state.artifacts}/criterion-7-pending-saved.png` });
  const during = (await (await page.request.get(apiUrl(`/deployments/${deploymentId}`))).json()) as { status: string };
  expect(["queued", "preparing", "building", "starting", "verifying"]).toContain(during.status);
  evidence(
    7,
    `COLOR=green (resource variable) saved while the deployment was ${during.status}: "Saved as a pending change"`
  );

  // The deployment ends with the configuration it started with.
  await githubDeploymentOf("production", pushed.sha);
  await expect
    .poll(async () => ((await (await page.request.get(appUrl(productionHost()))).json()) as AppAnswer).deployment, {
      timeout: 60_000,
    })
    .toBe(deploymentId);
  const answer = (await (await page.request.get(appUrl(productionHost()))).json()) as AppAnswer;
  expect(answer.color).toBe("blue");
  evidence(7, `deployment ${deploymentId} active with COLOR=${answer.color}: the change did not reach it`);

  await page.goto(`/resources/${resourceId}`);
  await expect(page.getByRole("status").filter({ hasText: "Changes pending" })).toBeVisible();
  await page.screenshot({ path: `${state.artifacts}/criterion-7-changes-pending.png` });
  evidence(
    7,
    "the resource page shows the alert Changes pending (the configuration changed since the active deployment)"
  );

  // Deploying applies it (a deploy replayed after a network change queues one more revision).
  await retryOnNetworkChange(page, "deploy", async () => {
    await page.goto(`/resources/${resourceId}`);
    await page.getByRole("button", { name: "Deploy", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /Revision \d+ queued/ })).toBeVisible({ timeout: 15_000 });
  });
  await expect
    .poll(async () => ((await (await page.request.get(appUrl(productionHost()))).json()) as AppAnswer).color, {
      timeout: 8 * 60_000,
      intervals: [3000],
    })
    .toBe("green");
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "Changes pending" })).toHaveCount(0);
  evidence(7, "Deploy from the UI: the next revision runs with COLOR=green and the pending change is gone");
  await context.close();
});

// --- Authentication -------------------------------------------------------------------------------

/** Routes reachable without a principal (apps/api/src/authz/routes.ts, `open(...)`). */
const PUBLIC_ROUTES = new Set([
  "POST /api/v1/agents/join",
  // The instance CA certificate, public by design: an agent compares its fingerprint before joining (NTA-112).
  "GET /api/v1/agents/ca",
  "POST /api/v1/webhooks/github",
  "GET /api/v1/git/github/app/callback",
  "GET /api/v1/auth-config",
  "POST /api/v1/bootstrap",
  "POST /api/v1/invitations/inspect",
  "POST /api/v1/tokens/device",
  "POST /api/v1/tokens/device/token",
]);

test("[8] No v1 route answers without authentication (enumeration); API tokens follow their scope and expiry", async ({
  browser,
  playwright,
}) => {
  const { resourceId } = shared();
  const owner = await ownerContext(browser);
  const page = await owner.newPage();

  const document = await page.request.get(`${state.apiUrl}/openapi/json`);
  expect(document.status()).toBe(200);
  const openapi = (await document.json()) as { paths: Record<string, Record<string, unknown>> };
  const anonymous = await playwright.request.newContext({ ignoreHTTPSErrors: true });
  const routes: string[] = [];
  const leaks: string[] = [];
  const fake = "00000000-0000-4000-8000-000000000000";
  for (const [path, operations] of Object.entries(openapi.paths)) {
    if (!path.startsWith("/api/v1/") || path.startsWith("/api/v1/auth/")) continue;
    for (const method of Object.keys(operations)) {
      // The terminal's WebSocket authenticates its first frame (a browser sends no header): below.
      if (method === "ws") continue;
      const route = `${method.toUpperCase()} ${path.replaceAll(/\{(\w+)\}/g, ":$1")}`;
      if (PUBLIC_ROUTES.has(route)) continue;
      routes.push(route);
      const url = `${state.apiUrl}${path.replaceAll(/\{\w+\}/g, fake)}`;
      // oxlint-disable-next-line no-await-in-loop -- sequential, against one API
      const response = await anonymous.fetch(url, {
        method,
        data: method === "get" ? undefined : {},
        failOnStatusCode: false,
      });
      if (response.status() !== 401) leaks.push(`${route}: ${response.status()}`);
    }
  }
  await anonymous.dispose();
  expect(routes.length).toBeGreaterThan(50);
  expect(leaks).toEqual([]);
  evidence(
    8,
    `${routes.length} v1 operations of /openapi/json called without credentials: all 401 (${PUBLIC_ROUTES.size} public routes and /auth/* excluded)`
  );

  // The terminal's WebSocket: a forged session token in the first frame gets no shell.
  const stranger = await browser.newPage({ ignoreHTTPSErrors: true });
  const socket = await stranger.evaluate(
    url =>
      new Promise<{ code: number; frames: string[] }>(resolve => {
        const frames: string[] = [];
        const ws = new WebSocket(url);
        ws.addEventListener("open", () =>
          ws.send(JSON.stringify({ type: "open", token: `${"a".repeat(32)}.${"b".repeat(43)}`, cols: 80, rows: 24 }))
        );
        ws.addEventListener("message", event => frames.push(typeof event.data === "string" ? event.data : "<binary>"));
        ws.addEventListener("close", event => resolve({ code: event.code, frames }));
        setTimeout(() => resolve({ code: -1, frames }), 15_000);
      }),
    `${state.apiUrl.replace(/^https/, "wss")}/api/v1/terminal`
  );
  await stranger.close();
  expect(socket.frames.join(" ")).not.toContain('"ready"');
  expect([4401, 4403]).toContain(socket.code);
  evidence(8, `WS /api/v1/terminal with a forged session token: closed ${socket.code}, no shell`);

  // Two personal tokens from /users/tokens: one limited to reading, one with every right.
  const readToken = await createToken(page, "m4-read", ["Read everything it may see"]);
  const allToken = await createToken(page, "m4-all", []);
  const withToken = async (token: string, method: string, path: string) => {
    const client = await playwright.request.newContext({ ignoreHTTPSErrors: true });
    const response = await client.fetch(apiUrl(path), {
      method,
      headers: { authorization: `Bearer ${token}` },
      data: method === "GET" ? undefined : {},
      failOnStatusCode: false,
    });
    const status = response.status();
    const code = ((await response.json().catch(() => ({}))) as { code?: string }).code;
    await client.dispose();
    return { status, code };
  };
  expect((await withToken(readToken, "GET", "/projects")).status).toBe(200);
  const outOfScope = await withToken(readToken, "POST", `/resources/${resourceId}/restart`);
  expect(outOfScope.status).toBe(403);
  evidence(8, `token m4-read (scope read): GET /projects 200, POST restart ${outOfScope.status} ${outOfScope.code}`);
  expect((await withToken(allToken, "GET", "/projects")).status).toBe(200);

  // Expiry: the token's expiry moved into the past in the database, as if its 30 days went by.
  const expired = await docker(
    "host",
    "exec",
    "ntacorn-production-postgres-1",
    "psql",
    "-U",
    "app",
    "-d",
    "app",
    "-c",
    "UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE name = 'm4-all'"
  );
  expect(expired.stdout).toContain("UPDATE 1");
  const afterExpiry = await withToken(allToken, "GET", "/projects");
  expect(afterExpiry.status).toBe(401);
  expect(afterExpiry.code).toBe("TOKEN_EXPIRED");
  evidence(8, `token m4-all after its expiry: GET /projects ${afterExpiry.status} ${afterExpiry.code}`);

  await page.goto("/users/tokens");
  await page.getByRole("button", { name: "Revoke m4-read" }).click();
  await page.getByRole("button", { name: "Revoke token" }).click();
  await expect(page.getByRole("list", { name: "API tokens" })).not.toContainText("m4-read");
  const revoked = await withToken(readToken, "GET", "/projects");
  expect(revoked.status).toBe(401);
  evidence(8, `token m4-read revoked from /users/tokens: GET /projects ${revoked.status}`);
  await owner.close();
});

/** Creates a personal API token from /users/tokens and returns its secret, shown once. */
async function createToken(page: Page, name: string, scopes: string[]): Promise<string> {
  await page.goto("/users/tokens");
  await page.getByRole("button", { name: "Create token" }).click();
  const dialog = page.getByRole("dialog", { name: "Create an API token" });
  await dialog.locator("#token-name").fill(name);
  await dialog.locator("#token-expiry").selectOption({ label: "30 days" });
  if (scopes.length) {
    await dialog.getByRole("radio", { name: "Only these capabilities" }).check();
    for (const scope of scopes)
      // oxlint-disable-next-line no-await-in-loop
      await dialog.getByLabel(scope).check();
  }
  await dialog.getByRole("button", { name: "Create token" }).click();
  const created = page.getByRole("dialog", { name: `Token ${name}` });
  const secret = (await created.getByTestId("one-time-secret").innerText()).trim();
  expect(secret).toMatch(/^acorn_pat_/);
  await created.getByRole("button", { name: "Done" }).click();
  return secret;
}
