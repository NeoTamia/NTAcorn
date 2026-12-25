import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  AcornError,
  DeploymentRecord,
  ExternalDeployment,
  ExternalDeploymentStore,
  GitAppCredentials,
  GitProvider,
  NormalizedGitEvent,
  RepositoryLink,
  Result,
  Issue,
} from "@neotamia/ntacorn-contracts";
import { createFakeGitHub, type FakeGitHub } from "@neotamia/ntacorn-test-utils/github";
import {
  buildAppManifest,
  convertManifestCode,
  createGitHubClient,
  createGitHubProvider,
  createGitHubStatusReporter,
  manifestCreationUrl,
  type GitHubAppConversion,
  type GitHubClient,
} from "@/index";

// Lot P against the fake GitHub of test-utils: the manifest flow, installation tokens, readFile,
// the CI state as the checks change, the Deployments reporter and signed deliveries. Ports 18580
// (fake GitHub) and 18582 (the webhook receiver standing in for the API) are reserved for lot P.

const FAKE_PORT = 18580;
const RECEIVER_PORT = 18582;
const PUBLIC_URL = `http://127.0.0.1:${RECEIVER_PORT}`;
const REPO = "neotamia/sample-app";
const OTHER_REPO = "neotamia/not-installed";

let github: FakeGitHub;
let conversion: GitHubAppConversion;
let credentials: GitAppCredentials | null = null;
let client: GitHubClient;
let provider: GitProvider;
let link: RepositoryLink;
let otherLink: RepositoryLink;
let firstSha: string;
const sleeps: number[] = [];

/** What the stand-in webhook route of the API answered, by delivery id. */
const received = new Map<string, Result<NormalizedGitEvent[], Issue[]>>();
let receiver: ReturnType<typeof Bun.serve>;

const now = () => new Date().toISOString();

function makeLink(fullName: string, installationId: number): RepositoryLink {
  const repository = github.repository(fullName);
  return {
    id: crypto.randomUUID(),
    resourceId: crypto.randomUUID(),
    installationId,
    owner: repository.owner.login,
    repo: repository.name,
    repoId: repository.id,
    defaultBranch: repository.defaultBranch,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

beforeAll(async () => {
  github = await createFakeGitHub({ port: FAKE_PORT });
  receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: RECEIVER_PORT,
    async fetch(request) {
      const result = await provider.verifyWebhook({
        headers: request.headers,
        body: new Uint8Array(await request.arrayBuffer()),
      });
      received.set(request.headers.get("x-github-delivery") ?? "", result);
      if (result.ok) return new Response(null, { status: 202 });
      return new Response(null, { status: result.error[0]?.code === "WEBHOOK_SIGNATURE_INVALID" ? 401 : 400 });
    },
  });
  client = createGitHubClient({
    apiUrl: github.url,
    credentials: async () => credentials,
    sleep: async ms => {
      sleeps.push(ms);
    },
  });
  provider = createGitHubProvider({ client, credentials: async () => credentials });
});

afterAll(async () => {
  await receiver?.stop(true);
  await github?.stop();
});

describe("GitHub App against the fake GitHub", () => {
  test("manifest flow: the browser posts the manifest, the callback code converts once", async () => {
    const manifest = buildAppManifest({ name: "NTAcorn lot P", publicUrl: PUBLIC_URL });
    const state = "state-0123456789abcdef";
    const response = await fetch(manifestCreationUrl({ webUrl: github.url, organization: "neotamia", state }), {
      method: "POST",
      body: new URLSearchParams({ manifest: JSON.stringify(manifest) }),
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    const callback = new URL(response.headers.get("location") ?? "");
    expect(`${callback.origin}${callback.pathname}`).toBe(`${PUBLIC_URL}/api/v1/git/github/app/callback`);
    expect(callback.searchParams.get("state")).toBe(state);
    const code = callback.searchParams.get("code") ?? "";

    conversion = await convertManifestCode({ apiUrl: github.url, code });
    const app = github.app;
    expect(conversion).toEqual({
      appId: app?.id as number,
      slug: app?.slug as string,
      htmlUrl: `${github.url}/apps/${app?.slug}`,
      clientId: app?.clientId as string,
      ownerLogin: "neotamia",
      privateKeyPem: app?.privateKeyPem as string,
      webhookSecret: app?.webhookSecret as string,
      clientSecret: app?.clientSecret as string,
    });
    expect(app?.manifest?.default_permissions).toEqual(manifest.default_permissions);
    expect(app?.manifest?.default_events).toEqual(manifest.default_events);
    expect(app?.hookUrl).toBe(`${PUBLIC_URL}/api/v1/webhooks/github`);

    await expect(convertManifestCode({ apiUrl: github.url, code })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    credentials = {
      appId: conversion.appId,
      clientId: conversion.clientId,
      privateKeyPem: conversion.privateKeyPem,
      webhookSecret: conversion.webhookSecret,
      clientSecret: conversion.clientSecret,
    };
  });

  test("the App JWT authenticates GET /app", async () => {
    const { data } = await client.request<{ id: number; permissions: Record<string, string> }>({
      method: "GET",
      path: "/app",
      auth: { kind: "app" },
    });
    expect(data.id).toBe(conversion.appId);
    expect(github.requests.at(-1)).toEqual({ method: "GET", path: "/app", auth: "app" });
  });

  test("installation tokens are minted once and cached", async () => {
    await github.addRepository({
      owner: "neotamia",
      name: "sample-app",
      files: { "paas.yaml": "version: 1\n", "services/api/paas.yaml": "version: 1 # api\n", "docs/é.md": "héllo\n" },
    });
    await github.addRepository({ owner: "neotamia", name: "not-installed", files: { "paas.yaml": "x\n" } });
    const installation = github.install({ account: "neotamia", repositories: [REPO] });
    link = makeLink(REPO, installation.id);
    otherLink = makeLink(OTHER_REPO, installation.id);
    firstSha = await github.resolve(REPO, "main");

    const minted = github.tokens.length;
    const first = await client.installationToken(installation.id);
    const second = await client.installationToken(installation.id);
    expect(second.token).toBe(first.token);
    expect(github.tokens.length).toBe(minted + 1);
    expect(first.username).toBe("x-access-token");
    expect(first.expiresAt.getTime()).toBeGreaterThan(Date.now() + 55 * 60_000);
  });

  test("an installation token the server expired is replaced on its 401", async () => {
    await client.installationToken(link.installationId);
    github.expireTokens();
    const minted = github.tokens.length;
    const { data } = await client.request<{ full_name: string }>({
      method: "GET",
      path: "/repos/neotamia/sample-app",
      auth: { kind: "installation", installationId: link.installationId },
    });
    expect(data.full_name).toBe(REPO);
    expect(github.tokens.length).toBe(minted + 1);
  });

  test("cloneCredential gives an x-access-token credential", async () => {
    const credential = await provider.cloneCredential(link);
    expect(credential.username).toBe("x-access-token");
    expect(github.tokens.some(token => token.token === credential.token)).toBe(true);
  });

  test("readFile reads through the contents API", async () => {
    expect(await provider.readFile(link, firstSha, "paas.yaml")).toBe("version: 1\n");
    expect(await provider.readFile(link, firstSha, "/services/api/paas.yaml")).toBe("version: 1 # api\n");
    expect(await provider.readFile(link, firstSha, "docs/é.md")).toBe("héllo\n");
    expect(await provider.readFile(link, firstSha, "missing.yaml")).toBeNull();
    // A later commit changes the file: the exact SHA is read, not the branch.
    const secondSha = await github.commit(REPO, { files: { "paas.yaml": "version: 2\n" } });
    expect(await provider.readFile(link, secondSha, "paas.yaml")).toBe("version: 2\n");
    expect(await provider.readFile(link, firstSha, "paas.yaml")).toBe("version: 1\n");
  });

  test("a repository the installation does not cover is REPOSITORY_NOT_ACCESSIBLE", async () => {
    const sha = await github.resolve(OTHER_REPO, "main");
    await expect(provider.readFile(otherLink, sha, "paas.yaml")).rejects.toMatchObject({
      code: "REPOSITORY_NOT_ACCESSIBLE",
    });
    await expect(provider.combinedCiState(otherLink, sha)).rejects.toMatchObject({ code: "REPOSITORY_NOT_ACCESSIBLE" });
  });

  test("combinedCiState follows the checks of the exact commit", async () => {
    const sha = await github.commit(REPO, { files: { "src/ci.txt": "1\n" } });
    expect(await provider.combinedCiState(link, sha)).toBe("success");
    github.setCheckRun(REPO, sha, { name: "build", status: "in_progress" });
    expect(await provider.combinedCiState(link, sha)).toBe("pending");
    github.setCheckRun(REPO, sha, { name: "build", conclusion: "success" });
    github.setStatus(REPO, sha, { context: "ci/lint", state: "pending" });
    expect(await provider.combinedCiState(link, sha)).toBe("pending");
    github.setStatus(REPO, sha, { context: "ci/lint", state: "success" });
    expect(await provider.combinedCiState(link, sha)).toBe("success");
    github.setCheckRun(REPO, sha, { name: "test", conclusion: "failure" });
    expect(await provider.combinedCiState(link, sha)).toBe("failure");
    github.setCheckRun(REPO, sha, { name: "test", conclusion: "success" });
    github.setStatus(REPO, sha, { context: "ci/e2e", state: "error" });
    expect(await provider.combinedCiState(link, sha)).toBe("failure");
    // Another commit keeps its own state.
    expect(await provider.combinedCiState(link, firstSha)).toBe("success");
  });

  test("429 and 5xx answers are retried, honouring Retry-After", async () => {
    sleeps.length = 0;
    github.failNext({ path: /\/check-runs$/, status: 429, retryAfter: 2 });
    github.failNext({ path: /\/status$/, status: 502 });
    expect(await provider.combinedCiState(link, firstSha)).toBe("success");
    expect(sleeps.toSorted((left, right) => left - right)).toEqual([1000, 2000]);
  });

  test("the reporter creates a deployment and posts its statuses", async () => {
    const store = memoryStore(link);
    const reporter = createGitHubStatusReporter({ client, store });
    const sha = await github.resolve(REPO, "main");
    const deployment = deploymentRecord({ ref: "refs/heads/main", commitSha: sha }, 7);
    await reporter.started({ deployment, environmentName: "production", transient: false });
    await reporter.started({ deployment, environmentName: "production", transient: false });

    const [created, ...others] = github.deployments(REPO);
    expect(others).toHaveLength(0);
    expect(created).toMatchObject({
      sha,
      ref: sha,
      environment: "production",
      transientEnvironment: false,
      description: "NTAcorn revision 7",
      payload: { deploymentId: deployment.id, resourceId: deployment.resourceId, revision: 7 },
    });
    expect(store.records.get(deployment.id)).toMatchObject({
      externalId: String(created?.id),
      environmentName: "production",
      lastState: "pending",
    });

    await reporter.updated({ deploymentId: deployment.id, state: "in_progress" });
    await reporter.updated({ deploymentId: deployment.id, state: "in_progress" });
    await reporter.updated({
      deploymentId: deployment.id,
      state: "success",
      environmentUrl: "https://api-acme.ntacorn.localhost",
      logUrl: "https://acorn.acme.dev/deployments/1",
    });
    expect(created?.statuses.map(status => status.state)).toEqual(["in_progress", "success"]);
    expect(created?.statuses.at(-1)).toMatchObject({
      environmentUrl: "https://api-acme.ntacorn.localhost/",
      logUrl: "https://acorn.acme.dev/deployments/1",
    });
    expect(store.records.get(deployment.id)?.lastState).toBe("success");

    // A deployment without a GitHub deployment, or of a resource without a link: nothing.
    await reporter.updated({ deploymentId: crypto.randomUUID(), state: "failure" });
    const unlinked = createGitHubStatusReporter({ client, store: memoryStore(null) });
    await unlinked.started({
      deployment: deploymentRecord({ ref: "main", commitSha: sha }, 1),
      environmentName: "x",
      transient: false,
    });
    expect(github.deployments(REPO)).toHaveLength(1);
  });

  test("a preview deployment is transient and ends inactive", async () => {
    const store = memoryStore(link);
    const reporter = createGitHubStatusReporter({ client, store });
    const sha = await github.commit(REPO, { branch: "feature", files: { "feature.txt": "1\n" } });
    const deployment = deploymentRecord({ ref: "refs/pull/3/head", commitSha: sha }, 1);
    await reporter.started({ deployment, environmentName: "preview/pr-3", transient: true });
    await reporter.updated({ deploymentId: deployment.id, state: "in_progress" });
    await reporter.updated({ deploymentId: deployment.id, state: "failure", logUrl: "https://acorn.acme.dev/d/2" });
    await reporter.updated({ deploymentId: deployment.id, state: "inactive" });
    const preview = github.deployments(REPO).find(entry => entry.environment === "preview/pr-3");
    expect(preview).toMatchObject({ sha, transientEnvironment: true, productionEnvironment: false });
    expect(preview?.statuses.map(status => status.state)).toEqual(["in_progress", "failure", "inactive"]);
  });

  test("signed deliveries reach the provider; a bad signature is refused", async () => {
    const sha = await github.resolve(REPO, "main");
    const push = await github.deliver("push", github.payloads.push(REPO, { ref: "refs/heads/main", after: sha }));
    expect(push.response.status).toBe(202);
    expect(received.get(push.deliveryId)).toEqual({
      ok: true,
      value: [
        expect.objectContaining({
          type: "push",
          deliveryId: push.deliveryId,
          installationId: link.installationId,
          branch: "main",
          headSha: sha,
          repository: expect.objectContaining({ repoId: link.repoId, owner: "neotamia", repo: "sample-app" }),
        }),
      ],
    });

    const fork = await github.deliver(
      "pull_request",
      github.payloads.pullRequest(REPO, {
        action: "opened",
        number: 4,
        headSha: sha,
        headRef: "patch",
        forkOwner: "outsider",
      })
    );
    expect(received.get(fork.deliveryId)).toMatchObject({
      ok: true,
      value: [{ type: "pull_request", fork: true, number: 4 }],
    });

    const check = await github.deliver(
      "check_run",
      github.payloads.checkRun(REPO, { sha, name: "build", conclusion: "failure" })
    );
    expect(received.get(check.deliveryId)).toMatchObject({
      ok: true,
      value: [{ type: "ci", state: "failure", source: "check_run" }],
    });

    const forged = await github.deliver("push", github.payloads.push(REPO, { ref: "refs/heads/main", after: sha }), {
      secret: "not-the-secret",
    });
    expect(forged.response.status).toBe(401);
    expect(received.get(forged.deliveryId)).toMatchObject({
      ok: false,
      error: [{ code: "WEBHOOK_SIGNATURE_INVALID" }],
    });

    const ping = await github.deliver("ping", { zen: "Design for failure.", hook_id: 1 });
    expect(received.get(ping.deliveryId)).toEqual({ ok: true, value: [] });
  });

  test("a suspended or removed installation is REPOSITORY_NOT_ACCESSIBLE", async () => {
    client.forgetInstallation(link.installationId);
    github.suspend(link.installationId);
    await expect(provider.cloneCredential(link)).rejects.toMatchObject({ code: "REPOSITORY_NOT_ACCESSIBLE" });
    github.suspend(link.installationId, false);
    expect((await provider.cloneCredential(link)).username).toBe("x-access-token");
    github.uninstall(link.installationId);
    client.forgetInstallation(link.installationId);
    const error = (await provider.cloneCredential(link).catch((caught: unknown) => caught)) as AcornError;
    expect(error).toMatchObject({ code: "REPOSITORY_NOT_ACCESSIBLE" });
    expect(error.message).toBe("The GitHub App cannot reach neotamia/sample-app");
  });
});

function deploymentRecord(source: { ref: string; commitSha: string }, revision: number): DeploymentRecord {
  return {
    id: crypto.randomUUID(),
    resourceId: link.resourceId,
    revision,
    status: "queued",
    trigger: "git_push",
    triggeredBy: "github",
    sourceRef: { kind: "git", url: "https://github.com/neotamia/sample-app.git", ...source },
    queuedAt: new Date(),
  };
}

/** ExternalDeploymentStore as the API implements it on the database, in memory. */
function memoryStore(
  linked: RepositoryLink | null
): ExternalDeploymentStore & { records: Map<string, ExternalDeployment> } {
  const records = new Map<string, ExternalDeployment>();
  return {
    records,
    async linkForDeployment() {
      return linked;
    },
    async find(deploymentId) {
      return records.get(deploymentId) ?? null;
    },
    async save(record) {
      const previous = records.get(record.deploymentId);
      const saved: ExternalDeployment = {
        ...record,
        createdAt: previous?.createdAt ?? new Date(now()),
        updatedAt: new Date(now()),
      };
      records.set(record.deploymentId, saved);
      return saved;
    },
  };
}
