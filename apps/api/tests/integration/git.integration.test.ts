import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { AcornEvent, Artifact, BackupTransfer, DeploymentSpec, Principal } from "@neotamia/ntacorn-contracts";
import { projectConfigEngine } from "@neotamia/ntacorn-core";
import { gitApps, previewPolicies } from "@neotamia/ntacorn-database";
import { createGitCliFetcher } from "@neotamia/ntacorn-git-cli";
import { TEST_PRINCIPALS, createFakeBuilder, projectMember, signWebhookBody } from "@neotamia/ntacorn-test-utils";
import { createFakeGitHub, type FakeGitHub, type FakeRepository } from "@neotamia/ntacorn-test-utils/github";
import { firstOf } from "@/auth/compose";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { createGitCredentialPort, createGitHubIntegration } from "@/git/github";
import { createSecretProviderRegistry } from "@/secrets/registry";
import { createFileWorkspace } from "@/worker/workspace";
import { GIT_APP, TOKEN, createHarness, seed, slug, until, type Harness } from "./harness";

// The Git integration of M3 on PostgreSQL and Redis, against the fake GitHub with the provider and
// reporter of lot P: the manifest flow, webhooks, triggers behind the CI gate, previews and the
// GitHub Deployments API. Repositories are cloned for real over file:// with the git CLI.

const FAKE_GITHUB_PORT = 18591;
const BUILT: Artifact = { imageRef: "registry.invalid/sample:built", imageDigest: `sha256:${"b".repeat(64)}` };
const BASIC_AUTH_PASSWORD = "preview-password-clear";

let github: FakeGitHub;
let h: Harness;
/** Principals by bearer token, next to the administrator token (lot J7). */
const principals = new Map<string, Principal>();
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
/** Every log line, the harness logger's and the console's, to check that no secret leaks. */
const logged: string[] = [];
const spies: ReturnType<typeof spyOn>[] = [];
const responses: string[] = [];

// Clones, builds and the fake GitHub's REST calls take longer than the default 5 s.
setDefaultTimeout(60_000);

const builder = createFakeBuilder("dockerfile", BUILT);
/** Holds the next build until the test releases it. */
function holdBuild() {
  const waiting: (() => void)[] = [];
  builder.behaviour = async () => {
    await new Promise<void>(resolve => waiting.push(resolve));
    return BUILT;
  };
  return {
    waiting,
    release() {
      builder.behaviour = BUILT;
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
}

beforeAll(async () => {
  github = await createFakeGitHub({ port: FAKE_GITHUB_PORT, hostname: "127.0.0.1" });
  for (const method of ["info", "warn", "error"] as const)
    spies.push(
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      })
    );
  h = await createHarness({
    builder,
    // M5-K (lot AD): previews are seeded by the backup engine of index.ts; lot AA delivers the
    // secrets (the DATABASE_URL of a bound database) as index.ts does.
    backups: {},
    secrets: repositories => ({
      providers: createSecretProviderRegistry({ repositories }),
      snapshots: repositories.deploymentSecrets,
    }),
    config: projectConfigEngine,
    fetcher: createGitCliFetcher({ allowFileUrls: true }),
    workspace: createFileWorkspace,
    log: (level, event, fields) => logged.push(JSON.stringify({ level, event, ...fields })),
    authenticator: firstOf(
      {
        async authenticate(request) {
          const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
          return principals.get(token) ?? null;
        },
      },
      createStaticTokenAuthenticator(TOKEN)
    ),
    git: repositories => {
      const integration = createGitHubIntegration({
        credentials: () => repositories.gitApps.credentials("github"),
        store: repositories.externalDeployments,
        apiUrl: github.url,
        webUrl: github.url,
        sleep: async () => undefined,
      });
      return {
        ...integration,
        webUrl: github.url,
        credentials: createGitCredentialPort(integration.provider, repositories.repositoryLinks),
      };
    },
  });
  // Every response body, for the secrets check.
  const api = h.api;
  h.api = async (...args: Parameters<typeof api>) => {
    const response = await api(...args);
    responses.push(JSON.stringify(response.body));
    return response;
  };
  await h.worker.start();
});
afterEach(async () => {
  await h.controlPlane.idle();
});
afterAll(async () => {
  await h.close();
  await github.stop();
  for (const spy of spies) spy.mockRestore();
});

let counter = 0;

/** Delivers a webhook to the API as GitHub would, signed with the App's secret. */
async function deliver(
  event: string,
  payload: unknown,
  options: { deliveryId?: string; signature?: string; body?: string } = {}
) {
  const body = options.body ?? JSON.stringify(payload);
  const deliveryId = options.deliveryId ?? crypto.randomUUID();
  const response = await h.app.handle(
    new Request("http://localhost/api/v1/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": options.signature ?? signWebhookBody(github.app?.webhookSecret ?? "none", body),
      },
      body,
    })
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, deliveryId, raw: body };
}

/** The App, through the manifest flow once. */
let appReady: Promise<void> | undefined;
function ensureApp(): Promise<void> {
  appReady ??= (async () => {
    const manifest = await h.api("POST", "/git/github/app/manifest", {});
    const code = github.createManifestCode(manifest.body.manifest, { owner: "admin" });
    const callback = await h.app.handle(
      new Request(`http://localhost/api/v1/git/github/app/callback?code=${code}&state=${manifest.body.state}`)
    );
    if (callback.status !== 200) throw new Error(`The App setup failed: ${callback.status}`);
  })();
  return appReady;
}

/** A repository of the fake GitHub, installed and announced by its installation webhook. */
async function installedRepository(): Promise<FakeRepository> {
  await ensureApp();
  counter += 1;
  const repository = await github.addRepository({
    owner: `org-${counter}`,
    name: "sample-app",
    files: { Dockerfile: "FROM scratch\n", "README.md": "sample\n" },
  });
  const installation = github.install({ account: repository.owner.login, repositories: [repository.fullName] });
  expect((await deliver("installation", github.payloads.installation(installation, "created"))).status).toBe(202);
  await h.processGitEvents();
  return repository;
}

/** A project whose `web` resource builds from a fresh repository linked to it. */
async function linkedProject() {
  const repository = await installedRepository();
  const seeded = await seed(h, GIT_APP);
  const link = await h.api("PUT", `/resources/${seeded.resource.id}/repository`, {
    owner: repository.owner.login,
    repo: repository.name,
  });
  expect(link.status).toBe(200);
  return { ...seeded, repository, link: link.body };
}

const deploymentsOf = async (resourceId: string) =>
  (await h.api("GET", `/resources/${resourceId}/deployments`)).body.items as {
    id: string;
    revision: number;
    status: string;
    trigger: string;
    sourceRef: { ref?: string; commitSha?: string };
  }[];
const settled = (deploymentId: string, status = "active") =>
  until(async () => (await h.api("GET", `/deployments/${deploymentId}`)).body.status === status);
const eventsNamed = <Name extends AcornEvent["name"]>(name: Name) =>
  h.events.filter((event): event is Extract<AcornEvent, { name: Name }> => event.name === name);
/** GitHub deployment statuses of a repository's deployments, oldest first. */
const githubStates = (repository: FakeRepository) =>
  github.deployments(repository.fullName).map(entry => ({
    environment: entry.environment,
    transient: entry.transientEnvironment,
    sha: entry.sha,
    states: entry.statuses.map(status => status.state),
    url: entry.statuses.findLast(status => status.environmentUrl)?.environmentUrl,
  }));
const envOf = (spec: DeploymentSpec, name: string) =>
  spec.services[0]?.env.find(entry => entry.name === name && "value" in entry) as { value: string } | undefined;

describe("GitHub App (M3-A, M3-C)", () => {
  test("the manifest flow stores the App encrypted; the state is single-use; no secret is returned", async () => {
    expect((await h.api("GET", "/git/github/app")).body.code).toBe("GIT_APP_NOT_CONFIGURED");
    expect((await h.api("GET", "/git/installations")).status).toBe(409);
    const manifest = await h.api("POST", "/git/github/app/manifest", { organization: "neotamia" });
    expect(manifest.status).toBe(201);
    const early = await h.api("POST", "/git/github/app/manifest", {});
    expect(manifest.body.url).toContain(`state=${manifest.body.state}`);
    expect(manifest.body.url).toContain("/organizations/neotamia/settings/apps/new");
    expect(manifest.body.manifest.hook_attributes.url).toBe("https://acorn.example.test/api/v1/webhooks/github");
    expect(manifest.body.manifest.default_permissions.deployments).toBe("write");

    const code = github.createManifestCode(manifest.body.manifest, { owner: "admin" });
    const callback = (state: string) =>
      h.app.handle(new Request(`http://localhost/api/v1/git/github/app/callback?code=${code}&state=${state}`));
    expect((await callback("forged-state-of-an-attacker")).status).toBe(401);
    const response = await callback(manifest.body.state);
    expect(response.status).toBe(200);
    const app = (await response.json()) as Record<string, unknown>;
    expect(app).toMatchObject({ provider: "github", appId: github.app?.id, slug: github.app?.slug });
    expect(Object.keys(app).toSorted()).toEqual(
      ["appId", "clientId", "createdAt", "htmlUrl", "id", "ownerLogin", "provider", "slug", "updatedAt"].toSorted()
    );
    // Spent: replaying the callback is refused.
    expect((await callback(manifest.body.state)).status).toBe(401);
    expect((await h.api("GET", "/git/github/app")).body.id).toBe(app.id);
    // L12: a configured App is never replaced silently, which would drop every installation and
    // link; it is removed first. Neither a new manifest nor a state issued earlier replaces it.
    expect((await h.api("POST", "/git/github/app/manifest", {})).body.code).toBe("CONFIG_CONFLICT");
    const earlier = await callback(early.body.state);
    expect(earlier.status).toBe(409);
    expect((await h.api("GET", "/git/github/app")).body.id).toBe(app.id);

    const [row] = await h.database.db.select().from(gitApps);
    for (const column of [row?.privateKey, row?.webhookSecret, row?.clientSecret])
      expect(column?.startsWith("enc:v1:")).toBe(true);
    expect(row?.webhookSecret).not.toContain(github.app?.webhookSecret ?? "missing");
    appReady = Promise.resolve();
  });

  test("an installation webhook caches the installation and its repositories", async () => {
    const repository = await installedRepository();
    const installations = (await h.api("GET", "/git/installations")).body.items;
    const installation = installations.find(
      (entry: { accountLogin: string }) => entry.accountLogin === repository.owner.login
    );
    expect(installation.repositories).toEqual([
      {
        repoId: repository.id,
        owner: repository.owner.login,
        repo: "sample-app",
        fullName: repository.fullName,
        private: repository.private,
        defaultBranch: "main",
      },
    ]);
    const listed = await h.api("GET", `/git/installations/${installation.installationId}/repositories`);
    expect(listed.body.items.map((entry: { repoId: number }) => entry.repoId)).toEqual([repository.id]);
    expect((await h.api("GET", "/git/installations/999999/repositories")).status).toBe(404);
  });
});

describe("repository links and triggers (I30, NTA-21)", () => {
  test("a link points the resource at the repository; absent links and triggers are 404 NOT_FOUND", async () => {
    const { resource, repository, link } = await linkedProject();
    expect(link).toMatchObject({ owner: repository.owner.login, repo: "sample-app", repoId: repository.id });
    const spec = (await h.api("GET", `/resources/${resource.id}`)).body.spec;
    expect(spec.source.repository).toEqual({
      // The clone_url GitHub gives: file:// on the fake GitHub.
      url: repository.cloneUrl,
      ref: "main",
      repositoryLinkId: link.id,
    });
    const other = await seed(h, GIT_APP);
    expect(await h.api("GET", `/resources/${other.resource.id}/repository`)).toMatchObject({
      status: 404,
      body: { code: "NOT_FOUND" },
    });
    expect(
      (await h.api("PUT", `/resources/${other.resource.id}/repository`, { owner: "nobody", repo: "nothing" })).body.code
    ).toBe("REPOSITORY_NOT_ACCESSIBLE");
    expect(
      (await h.api("POST", `/resources/${resource.id}/triggers`, { kind: "branch", pattern: "a b" })).body.code
    ).toBe("TRIGGER_PATTERN_INVALID");
    const trigger = await h.api("POST", `/resources/${resource.id}/triggers`, { kind: "branch", pattern: "main" });
    expect(trigger).toMatchObject({ status: 201, body: { requireCiPass: true, enabled: true } });
    expect((await h.api("PATCH", `/triggers/${trigger.body.id}`, { enabled: false })).body.enabled).toBe(false);
    expect((await h.api("DELETE", `/triggers/${trigger.body.id}`)).status).toBe(202);
    expect((await h.api("DELETE", `/triggers/${trigger.body.id}`)).body.code).toBe("NOT_FOUND");
    // `acorn resource create --git <url>` then `acorn resource link`: the ref and build stay.
    const created = await h.api("POST", `/environments/${other.environment.id}/resources`, {
      slug: "api",
      name: "API",
      spec: {
        ...GIT_APP,
        source: { ...GIT_APP.source, repository: { url: "https://example.invalid/old.git", ref: "release" } },
      },
    });
    await h.api("PUT", `/resources/${created.body.id}/repository`, {
      owner: repository.owner.login,
      repo: "sample-app",
      path: "apps/api",
    });
    expect((await h.api("GET", `/resources/${created.body.id}`)).body.spec.source).toMatchObject({
      build: { type: "dockerfile" },
      repository: { url: repository.cloneUrl, ref: "release", path: "apps/api" },
    });
    expect((await h.api("DELETE", `/resources/${resource.id}/repository`)).status).toBe(202);
    expect(
      (await h.api("GET", `/resources/${resource.id}`)).body.spec.source.repository.repositoryLinkId
    ).toBeUndefined();
  });
});

describe("repository links restricted per project (lot J7, M13, NTA-120)", () => {
  test("a project admin links repositories of the installations its project allows; links made stay", async () => {
    const repository = await installedRepository();
    const installations = (await h.api("GET", "/git/installations")).body.items as {
      installationId: number;
      accountLogin: string;
    }[];
    const installationId = installations.find(entry => entry.accountLogin === repository.owner.login)?.installationId;
    expect(installationId).toBeNumber();
    const own = await seed(h, GIT_APP);
    const other = await seed(h, GIT_APP);
    principals.set("own-admin", projectMember("project_admin", { projectId: own.project.id }));
    principals.set("other-admin", projectMember("project_admin", { projectId: other.project.id }));
    principals.set("org-admin", TEST_PRINCIPALS.admin);
    const target = { owner: repository.owner.login, repo: repository.name };
    const link = (resourceId: string, token: string, body: object = target) =>
      h.api("PUT", `/resources/${resourceId}/repository`, body, bearer(token));
    const allowed = `/projects/${own.project.id}/git/installations`;

    // Nothing allowed yet: the project admin is refused, with the installation's account named.
    const refused = await link(own.resource.id, "own-admin");
    expect(refused).toMatchObject({ status: 403, body: { code: "GIT_INSTALLATION_NOT_ALLOWED" } });
    expect(refused.body.detail).toContain(repository.owner.login);
    expect((await h.api("GET", `/resources/${own.resource.id}/repository`)).status).toBe(404);
    // Only owners and admins keep the list; the project's members read it.
    expect((await h.api("PUT", `${allowed}/${installationId}`, undefined, bearer("own-admin"))).body.code).toBe(
      "FORBIDDEN"
    );
    expect(await h.api("GET", allowed, undefined, bearer("own-admin"))).toMatchObject({
      status: 200,
      body: { items: [] },
    });

    const allow = await h.api("PUT", `${allowed}/${installationId}`, undefined, bearer("org-admin"));
    expect(allow).toMatchObject({
      status: 200,
      body: { projectId: own.project.id, installationId, accountLogin: repository.owner.login },
    });
    expect((await h.api("PUT", `${allowed}/${installationId}`)).status).toBe(200);
    expect((await h.api("GET", allowed, undefined, bearer("own-admin"))).body.items).toHaveLength(1);
    expect((await h.api("PUT", `${allowed}/987654321`)).body.code).toBe("NOT_FOUND");

    expect((await link(own.resource.id, "own-admin")).status).toBe(200);
    // The list is per project: the same installation stays closed to another project's admin.
    expect((await link(other.resource.id, "other-admin")).body.code).toBe("GIT_INSTALLATION_NOT_ALLOWED");

    // Denied again: the existing link stays, and its resource may keep (and edit) it.
    expect((await h.api("DELETE", `${allowed}/${installationId}`, undefined, bearer("org-admin"))).status).toBe(202);
    expect((await h.api("DELETE", `${allowed}/${installationId}`)).body.code).toBe("NOT_FOUND");
    expect((await h.api("GET", `/resources/${own.resource.id}/repository`)).body.repoId).toBe(repository.id);
    expect((await link(own.resource.id, "own-admin", { ...target, path: "apps/web" })).body.path).toBe("apps/web");
    // A new link through it is refused again, to any resource of the project.
    const second = await h.api(
      "POST",
      `/environments/${own.environment.id}/resources`,
      { slug: "api", name: "API", spec: GIT_APP },
      bearer("own-admin")
    );
    expect(second.status).toBe(201);
    expect((await link(second.body.id, "own-admin")).body.code).toBe("GIT_INSTALLATION_NOT_ALLOWED");

    // Owners and admins link any repository the App reaches, without the list.
    expect((await link(other.resource.id, "org-admin")).status).toBe(200);
    expect((await link(second.body.id, "org-admin")).status).toBe(200);
  });
});

describe("repository link of a spec (security review)", () => {
  test("a spec cannot name another resource's link, nor move the URL its own link clones from", async () => {
    const victim = await linkedProject();
    const { resource, link, repository } = await linkedProject();
    const current = (await h.api("GET", `/resources/${resource.id}`)).body;
    const patch = (repositoryFields: object) =>
      h.api(
        "PATCH",
        `/resources/${resource.id}`,
        { spec: { ...current.spec, source: { ...current.spec.source, repository: repositoryFields } } },
        { "if-match": `"${current.specVersion}"` }
      );
    const borrowed = await patch({ url: repository.cloneUrl, ref: "main", repositoryLinkId: victim.link.id });
    expect(borrowed).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const moved = await patch({ url: "https://attacker.invalid/x.git", ref: "main", repositoryLinkId: link.id });
    expect(moved).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    // The link and its URL kept, other fields change as before.
    const kept = await patch({ url: repository.cloneUrl, ref: "release", repositoryLinkId: link.id });
    expect(kept.status).toBe(200);
    expect(kept.body.spec.source.repository).toMatchObject({ ref: "release", repositoryLinkId: link.id });

    const created = await h.api("POST", `/environments/${resource.environmentId}/resources`, {
      slug: slug("borrow"),
      name: "Borrow",
      spec: {
        ...GIT_APP,
        source: {
          ...GIT_APP.source,
          repository: { url: "https://attacker.invalid/x.git", repositoryLinkId: victim.link.id },
        },
      },
    });
    expect(created).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
  });
});

describe("push and tag triggers behind the CI gate (M3-H, I35)", () => {
  test("a push with a pending CI deploys nothing; once the CI passes the exact commit deploys", async () => {
    const { resource, repository } = await linkedProject();
    await h.api("POST", `/resources/${resource.id}/triggers`, { kind: "branch", pattern: "main" });
    const sha = await github.commit(repository.fullName, { branch: "main", files: { "app.txt": "v2\n" } });
    github.setCheckRun(repository.fullName, sha, { name: "ci", status: "in_progress" });

    const push = await deliver(
      "push",
      github.payloads.push(repository.fullName, { ref: "refs/heads/main", after: sha })
    );
    expect(push.status).toBe(202);
    await h.processGitEvents();
    expect(await deploymentsOf(resource.id)).toEqual([]);
    expect(eventsNamed("trigger.pending").at(-1)?.payload).toMatchObject({ resourceId: resource.id, waitingFor: "ci" });

    // The poll asks again while the CI runs; the check run event opens the gate.
    await h.controlPlane.git.engine.pollCi();
    expect(await deploymentsOf(resource.id)).toEqual([]);
    github.setCheckRun(repository.fullName, sha, { name: "ci", status: "completed", conclusion: "success" });
    await deliver("check_run", github.payloads.checkRun(repository.fullName, { sha, name: "ci" }));
    await h.processGitEvents();

    const [deployment] = await deploymentsOf(resource.id);
    expect(deployment).toMatchObject({
      revision: 1,
      trigger: "git_push",
      sourceRef: { ref: "refs/heads/main", commitSha: sha },
    });
    await settled(deployment?.id ?? "");
    await h.controlPlane.idle();
    // The commit that ran is the exact head SHA of the push (I35), cloned with the installation token.
    const detail = (await h.api("GET", `/deployments/${deployment?.id}`)).body;
    expect(envOf(detail.spec, "ACORN_GIT_SHA")?.value).toBe(sha);
    const primary = (await h.api("GET", `/resources/${resource.id}/domains`)).body.items[0].host;
    expect(githubStates(repository)).toEqual([
      {
        environment: "production",
        transient: false,
        sha,
        states: ["in_progress", "success"],
        // The reporter sends a normalized URL.
        url: `https://${primary}/`,
      },
    ]);
  });

  test("a tag deploys through its tag trigger, without the CI when it ignores it", async () => {
    const { resource, repository } = await linkedProject();
    await h.api("POST", `/resources/${resource.id}/triggers`, { kind: "tag", pattern: "v*", requireCiPass: false });
    const sha = await github.tag(repository.fullName, "v1.0.0");
    await deliver("push", github.payloads.push(repository.fullName, { ref: "refs/tags/v1.0.0", after: sha }));
    await deliver("push", github.payloads.push(repository.fullName, { ref: "refs/tags/release-1", after: sha }));
    await h.processGitEvents();
    const deployments = await deploymentsOf(resource.id);
    expect(deployments.map(entry => entry.trigger)).toEqual(["git_tag"]);
    // NTA-92: the deployment names the tag, GitHub still deploys the exact commit.
    expect(deployments[0]?.sourceRef).toMatchObject({ ref: "refs/tags/v1.0.0", commitSha: sha });
    await settled(deployments[0]?.id ?? "");
    await h.controlPlane.idle();
    expect(github.deployments(repository.fullName).map(entry => entry.ref)).toEqual([sha]);
  });

  test("a failed CI drops the trigger; a new push of the ref replaces the pending one", async () => {
    const { resource, repository } = await linkedProject();
    await h.api("POST", `/resources/${resource.id}/triggers`, { kind: "branch", pattern: "main" });
    const first = await github.commit(repository.fullName, { branch: "main", files: { "a.txt": "1\n" } });
    github.setCheckRun(repository.fullName, first, { name: "ci", status: "in_progress" });
    await deliver("push", github.payloads.push(repository.fullName, { ref: "refs/heads/main", after: first }));
    const second = await github.commit(repository.fullName, { branch: "main", files: { "a.txt": "2\n" } });
    github.setCheckRun(repository.fullName, second, { name: "ci", status: "in_progress" });
    await deliver("push", github.payloads.push(repository.fullName, { ref: "refs/heads/main", after: second }));
    await h.processGitEvents();
    expect(eventsNamed("trigger.dropped").at(-1)?.payload).toMatchObject({ commitSha: first, cause: "superseded" });

    github.setCheckRun(repository.fullName, second, { name: "ci", status: "completed", conclusion: "failure" });
    await deliver("check_run", github.payloads.checkRun(repository.fullName, { sha: second, name: "ci" }));
    await h.processGitEvents();
    expect(eventsNamed("trigger.dropped").at(-1)?.payload).toMatchObject({ commitSha: second, cause: "ci_failed" });
    expect(await deploymentsOf(resource.id)).toEqual([]);
    expect(await h.repositories.pendingTriggers.listByCommit(second)).toEqual([]);
  });
});

describe("webhooks (I31)", () => {
  test("a redelivery is accepted and changes nothing; an invalid signature is refused with 401", async () => {
    const { resource, repository } = await linkedProject();
    await h.api("POST", `/resources/${resource.id}/triggers`, {
      kind: "branch",
      pattern: "main",
      requireCiPass: false,
    });
    const sha = await github.commit(repository.fullName, { branch: "main", files: { "b.txt": "1\n" } });
    const payload = github.payloads.push(repository.fullName, { ref: "refs/heads/main", after: sha });
    const first = await deliver("push", payload);
    await h.processGitEvents();
    const again = await deliver("push", payload, { deliveryId: first.deliveryId });
    expect(again.status).toBe(202);
    await h.processGitEvents();
    expect((await deploymentsOf(resource.id)).length).toBe(1);
    // L10: the HMAC does not cover the delivery id: the captured body replayed under a new id is a
    // redelivery too.
    const replayed = await deliver("push", payload);
    expect(replayed.status).toBe(202);
    expect(replayed.deliveryId).not.toBe(first.deliveryId);
    await h.processGitEvents();
    expect((await deploymentsOf(resource.id)).length).toBe(1);

    const forged = await deliver("push", payload, { signature: `sha256=${"0".repeat(64)}` });
    expect(forged).toMatchObject({ status: 401, body: { code: "WEBHOOK_SIGNATURE_INVALID" } });
    const unsigned = await h.app.handle(
      new Request("http://localhost/api/v1/webhooks/github", {
        method: "POST",
        headers: { "x-github-event": "push", "x-github-delivery": crypto.randomUUID() },
        body: first.raw,
      })
    );
    expect(unsigned.status).toBe(401);
    expect(
      await h.repositories.webhookDeliveries.record({
        deliveryId: forged.deliveryId,
        provider: "github",
        event: "push",
      })
    ).toBe(true);
    const ping = await deliver("ping", { zen: "Keep it logically awesome." });
    expect(ping.status).toBe(202);
    await settled((await deploymentsOf(resource.id))[0]?.id ?? "");
  });
});

describe("previews (NTA-15, M3-F, M3-G, I32, I33)", () => {
  test("a pull request creates pr-<n> from the template; synchronize redeploys it; closing removes it", async () => {
    const { project, environment, resource, repository } = await linkedProject();
    await h.api("PATCH", "/instance/settings", { previewDomain: "preview.ntacorn.localhost" });
    await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [
        { key: "API_URL", value: "https://api.example" },
        { key: "TOKEN", value: "default-token", isSecret: true },
      ],
    });
    const profile = await h.api("PUT", `/environments/${environment.id}/variables?profile=preview`, {
      variables: [{ key: "API_URL", value: "https://api.preview.example" }],
    });
    expect(profile.body.items).toEqual([expect.objectContaining({ key: "API_URL", profile: "preview" })]);
    const policy = await h.api("PUT", `/projects/${project.id}/preview-policy`, {
      enabled: true,
      requireCiPass: false,
      basicAuth: { user: "review", password: BASIC_AUTH_PASSWORD },
    });
    expect(policy.body).toMatchObject({ enabled: true, basicAuth: { user: "review" } });
    expect(JSON.stringify(policy.body)).not.toContain(BASIC_AUTH_PASSWORD);

    const head = await github.commit(repository.fullName, { branch: "feature", files: { "f.txt": "1\n" } });
    const held = holdBuild();
    const opened = github.payloads.pullRequest(repository.fullName, {
      action: "opened",
      number: 7,
      headSha: head,
      headRef: "feature",
    });
    await deliver("pull_request", opened);
    await h.processGitEvents();

    const previewEnv = (await h.api("GET", `/projects/${project.id}/environments`)).body.items.find(
      (entry: { slug: string }) => entry.slug === "pr-7"
    );
    expect(previewEnv).toMatchObject({
      kind: "preview",
      serverId: environment.serverId,
      preview: { pullRequest: 7, sha: head },
    });
    const [copy] = (await h.api("GET", `/environments/${previewEnv.id}/resources`)).body.items;
    expect(copy).toMatchObject({ slug: "web", spec: { exposure: { http: { basicAuth: { user: "review" } } } } });
    expect(copy.spec.exposure.http.basicAuth.passwordHash).toStartWith("$2");
    expect((await h.api("GET", `/resources/${copy.id}/repository`)).body.repoId).toBe(repository.id);
    const [first] = await deploymentsOf(copy.id);
    expect(first).toMatchObject({ trigger: "pull_request", sourceRef: { ref: "refs/pull/7/head", commitSha: head } });
    // NTA-93: deploying, without a URL, until its first deployment is activated.
    await until(() => held.waiting.length === 1);
    const [deploying] = (await h.api("GET", `/projects/${project.id}/previews`)).body.items;
    expect(deploying).toMatchObject({ pullRequest: 7, state: "deploying", environmentId: previewEnv.id });
    expect(deploying).not.toHaveProperty("url");
    held.release();
    await settled(first?.id ?? "");
    await h.controlPlane.idle();

    // M3-G: one label below the preview domain; PREVIEW_URL and the preview profile over default.
    const host = `web-pr-7-${project.slug}.preview.ntacorn.localhost`;
    expect(
      (await h.api("GET", `/resources/${copy.id}/domains`)).body.items.map((d: { host: string }) => d.host)
    ).toEqual([host]);
    const detail = (await h.api("GET", `/deployments/${first?.id}`)).body;
    expect(envOf(detail.spec, "PREVIEW_URL")?.value).toBe(`https://${host}`);
    expect(detail.effectiveConfig.variables).toEqual(
      expect.arrayContaining([{ name: "API_URL", value: "https://api.preview.example" }])
    );
    expect((await h.api("GET", `/projects/${project.id}/previews`)).body.items).toEqual([
      expect.objectContaining({
        pullRequest: 7,
        state: "active",
        environmentId: previewEnv.id,
        url: `https://${host}`,
      }),
    ]);
    // The GitHub status follows the activation asynchronously.
    await until(() => githubStates(repository).at(-1)?.states.at(-1) === "success");
    expect(githubStates(repository).at(-1)).toEqual({
      environment: "preview/pr-7",
      transient: true,
      sha: head,
      states: ["in_progress", "success"],
      url: `https://${host}/`,
    });

    // I32: a new head redeploys the same environment, a new revision of the same resource.
    const next = await github.commit(repository.fullName, { branch: "feature", files: { "f.txt": "2\n" } });
    await deliver("pull_request", {
      ...opened,
      action: "synchronize",
      pull_request: {
        ...(opened.pull_request as object),
        head: { ...(opened.pull_request as { head: object }).head, sha: next },
      },
    });
    await h.processGitEvents();
    const after = await deploymentsOf(copy.id);
    expect(after.map(entry => entry.revision)).toEqual([2, 1]);
    await settled(after[0]?.id ?? "");
    await h.controlPlane.idle();
    expect(
      (await h.api("GET", `/projects/${project.id}/environments`)).body.items.filter(
        (entry: { kind: string }) => entry.kind === "preview"
      )
    ).toHaveLength(1);

    // I33: closing deletes the environment with its volumes, and its GitHub deployments go inactive.
    await deliver("pull_request", { ...opened, action: "closed" });
    await h.processGitEvents();
    await until(async () => (await h.api("GET", `/environments/${previewEnv.id}`)).status === 404);
    expect(h.removed.filter(entry => entry.ref.environmentId === previewEnv.id).map(entry => entry.volumes)).toEqual([
      "delete-all",
    ]);
    for (const entry of githubStates(repository).filter(state => state.environment === "preview/pr-7"))
      expect(entry.states.at(-1)).toBe("inactive");
    expect(eventsNamed("preview.destroyed").at(-1)?.payload).toMatchObject({ pullRequest: 7, cause: "closed" });
    expect((await h.api("GET", `/projects/${project.id}/previews`)).body.items).toEqual([]);
    // The production deployment of the resource is untouched.
    expect((await h.api("GET", `/resources/${resource.id}`)).status).toBe(200);
  });

  test("a fork's pull request waits for an approval (I34), then deploys behind the CI gate", async () => {
    const { project, repository } = await linkedProject();
    await h.api("PUT", `/projects/${project.id}/preview-policy`, { enabled: true });
    const head = await github.commit(repository.fullName, { branch: "contrib", files: { "c.txt": "1\n" } });
    await deliver(
      "pull_request",
      github.payloads.pullRequest(repository.fullName, {
        action: "opened",
        number: 9,
        headSha: head,
        headRef: "contrib",
        forkOwner: "stranger",
      })
    );
    await h.processGitEvents();
    const previews = (await h.api("GET", `/projects/${project.id}/previews`)).body.items;
    expect(previews).toEqual([
      expect.objectContaining({ pullRequest: 9, state: "awaiting_approval", fork: true, headSha: head }),
    ]);
    expect(previews[0]).not.toHaveProperty("environmentId");

    const approved = await h.api("POST", `/projects/${project.id}/previews/9/approve`, { headSha: head });
    expect(approved.status).toBe(202);
    await h.controlPlane.idle();
    const environment = (await h.api("GET", `/projects/${project.id}/environments`)).body.items.find(
      (entry: { slug: string }) => entry.slug === "pr-9"
    );
    const [copy] = (await h.api("GET", `/environments/${environment.id}/resources`)).body.items;
    const [deployment] = await deploymentsOf(copy.id);
    await settled(deployment?.id ?? "");
    expect((await h.api("POST", `/projects/${project.id}/previews/10/approve`, { headSha: head })).body.code).toBe(
      "NOT_FOUND"
    );
    expect((await h.api("DELETE", `/projects/${project.id}/previews/9`)).status).toBe(202);
    await h.controlPlane.idle();
    expect(eventsNamed("preview.destroyed").at(-1)?.payload).toMatchObject({ pullRequest: 9, cause: "manual" });
  });

  test("a fork approval covers the reviewed head only: a new push needs a new approval (NTA-114)", async () => {
    const { project, repository } = await linkedProject();
    await h.api("PUT", `/projects/${project.id}/preview-policy`, { enabled: true, requireCiPass: false });
    const fork = (headSha: string, action: "opened" | "synchronize") =>
      deliver(
        "pull_request",
        github.payloads.pullRequest(repository.fullName, {
          action,
          number: 11,
          headSha,
          headRef: "contrib-11",
          forkOwner: "stranger",
        })
      );
    const reviewed = await github.commit(repository.fullName, { branch: "contrib-11", files: { "r.txt": "1\n" } });
    await fork(reviewed, "opened");
    await h.processGitEvents();
    // The author pushes after the review, before the approval.
    const pushed = await github.commit(repository.fullName, { branch: "contrib-11", files: { "r.txt": "2\n" } });
    await fork(pushed, "synchronize");
    await h.processGitEvents();

    const stale = await h.api("POST", `/projects/${project.id}/previews/11/approve`, { headSha: reviewed });
    expect(stale).toMatchObject({ status: 409, body: { code: "CONFIG_CONFLICT" } });
    expect(stale.body.detail).toContain(pushed.slice(0, 12));
    expect((await h.api("POST", `/projects/${project.id}/previews/11/approve`, {})).status).toBe(422);
    await h.controlPlane.idle();
    expect(
      (await h.api("GET", `/projects/${project.id}/environments`)).body.items.map(
        (entry: { slug: string }) => entry.slug
      )
    ).not.toContain("pr-11");
    const waiting = (await h.api("GET", `/projects/${project.id}/previews`)).body.items;
    expect(waiting).toEqual([
      expect.objectContaining({ pullRequest: 11, state: "awaiting_approval", headSha: pushed }),
    ]);

    // The admin reviews the new head and approves it: it deploys, that commit only.
    expect((await h.api("POST", `/projects/${project.id}/previews/11/approve`, { headSha: pushed })).status).toBe(202);
    await h.controlPlane.idle();
    const environment = (await h.api("GET", `/projects/${project.id}/environments`)).body.items.find(
      (entry: { slug: string }) => entry.slug === "pr-11"
    );
    const [copy] = (await h.api("GET", `/environments/${environment.id}/resources`)).body.items;
    const [deployment] = await deploymentsOf(copy.id);
    await settled(deployment?.id ?? "");
    expect((await h.api("GET", `/deployments/${deployment?.id}`)).body.sourceRef.commitSha).toBe(pushed);

    // A later push waits again for an approval of its own.
    const later = await github.commit(repository.fullName, { branch: "contrib-11", files: { "r.txt": "3\n" } });
    await fork(later, "synchronize");
    await h.processGitEvents();
    await h.controlPlane.idle();
    expect(await deploymentsOf(copy.id)).toHaveLength(1);
    expect((await h.api("GET", `/projects/${project.id}/previews`)).body.items).toEqual([
      expect.objectContaining({ pullRequest: 11, state: "awaiting_approval", headSha: later }),
    ]);
    expect((await h.api("DELETE", `/projects/${project.id}/previews/11`)).status).toBe(202);
    await h.controlPlane.idle();
  });

  test("a manual deployment refuses a commit only an unapproved fork pull request holds (NTA-115)", async () => {
    const { project, repository, resource } = await linkedProject();
    await h.api("PUT", `/projects/${project.id}/preview-policy`, { enabled: true, requireCiPass: false });
    // The head of a fork's pull request: GitHub serves it at refs/pull/12/head, on no branch nor tag.
    const head = await github.commit(repository.fullName, { branch: "fork-12", files: { "f.txt": "fork\n" } });
    const dir = github.repository(repository.fullName).dir;
    for (const args of [
      ["update-ref", "refs/pull/12/head", head],
      ["branch", "-D", "fork-12"],
    ])
      expect(Bun.spawnSync({ cmd: ["git", "-C", dir, ...args], env: { PATH: process.env.PATH ?? "" } }).exitCode).toBe(
        0
      );
    await deliver(
      "pull_request",
      github.payloads.pullRequest(repository.fullName, {
        action: "opened",
        number: 12,
        headSha: head,
        headRef: "fork-12",
        forkOwner: "stranger",
      })
    );
    await h.processGitEvents();

    // A deployer names the fork's head on the production resource: refused at the fetch.
    const manual = async () => {
      const queued = await h.api("POST", `/resources/${resource.id}/deployments`, { ref: head });
      expect(queued.status).toBe(202);
      await until(async () =>
        ["active", "failed"].includes((await h.api("GET", `/deployments/${queued.body.id}`)).body.status)
      );
      return (await h.api("GET", `/deployments/${queued.body.id}`)).body;
    };
    expect(await manual()).toMatchObject({ status: "failed", error: { code: "PREVIEW_FORK_NOT_APPROVED" } });

    // Once that head is approved and its preview deployed, the commit may deploy elsewhere too.
    expect((await h.api("POST", `/projects/${project.id}/previews/12/approve`, { headSha: head })).status).toBe(202);
    await h.controlPlane.idle();
    const environment = (await h.api("GET", `/projects/${project.id}/environments`)).body.items.find(
      (entry: { slug: string }) => entry.slug === "pr-12"
    );
    const [copy] = (await h.api("GET", `/environments/${environment.id}/resources`)).body.items;
    const [preview] = await deploymentsOf(copy.id);
    await settled(preview?.id ?? "");
    expect(await manual()).toMatchObject({ status: "active", sourceRef: { ref: head } });
    expect((await h.api("DELETE", `/projects/${project.id}/previews/12`)).status).toBe(202);
    await h.controlPlane.idle();
  });

  test("maxConcurrent refuses a new preview with PREVIEW_LIMIT_REACHED; the TTL sweeper removes idle ones", async () => {
    const { project, repository } = await linkedProject();
    await h.api("PUT", `/projects/${project.id}/preview-policy`, {
      enabled: true,
      requireCiPass: false,
      maxConcurrent: 1,
      ttl: "1h",
    });
    const open = async (number: number) => {
      const head = await github.commit(repository.fullName, {
        branch: `pr-${number}`,
        files: { "n.txt": `${number}\n` },
      });
      await deliver(
        "pull_request",
        github.payloads.pullRequest(repository.fullName, {
          action: "opened",
          number,
          headSha: head,
          headRef: `pr-${number}`,
        })
      );
      await h.processGitEvents();
    };
    await open(1);
    // pr-1 is active once its first deployment is (NTA-93).
    const [first] = await h.repositories.environments.listPreviews(project.id);
    for (const resource of await h.repositories.resources.listByEnvironment(first?.id ?? ""))
      for (const deployment of await deploymentsOf(resource.id)) await settled(deployment.id);
    await open(2);
    const previews = (await h.api("GET", `/projects/${project.id}/previews`)).body.items;
    expect(previews.map((entry: { pullRequest: number; state: string }) => [entry.pullRequest, entry.state])).toEqual([
      [1, "active"],
      [2, "awaiting_approval"],
    ]);
    const second = previews.find((entry: { pullRequest: number }) => entry.pullRequest === 2);
    expect(
      await h.api("POST", `/projects/${project.id}/previews/2/approve`, { headSha: second.headSha })
    ).toMatchObject({
      status: 409,
      body: { code: "PREVIEW_LIMIT_REACHED" },
    });
    const environments = await h.repositories.environments.listPreviews(project.id);
    expect(environments.map(entry => entry.slug)).toEqual(["pr-1"]);
    for (const resource of await h.repositories.resources.listByEnvironment(environments[0]?.id ?? ""))
      for (const deployment of await deploymentsOf(resource.id)) await settled(deployment.id);
    await h.controlPlane.idle();

    // Nothing happened on pr-1 for longer than its TTL.
    expect(await h.controlPlane.previews.sweep(new Date(Date.now() + 2 * 3_600_000))).toBe(1);
    await h.controlPlane.idle();
    expect(await h.repositories.environments.listPreviews(project.id)).toEqual([]);
    expect(eventsNamed("preview.destroyed").at(-1)?.payload).toMatchObject({ pullRequest: 1, cause: "expired" });
  });

  test("the preview profile is limited to the template environment", async () => {
    const { project } = await linkedProject();
    const staging = await h.api("POST", `/projects/${project.id}/environments`, { slug: "other", name: "Other" });
    expect(
      (await h.api("PUT", `/environments/${staging.body.id}/variables?profile=preview`, { variables: [] })).body.code
    ).toBe("VALIDATION_ERROR");
    await h.database.db.delete(previewPolicies);
  });
});

describe("secrets (M3-C)", () => {
  test("no App secret, clone token or basic auth password appears in a response or a log line", async () => {
    const credentials = await h.repositories.gitApps.credentials("github");
    const secrets = [
      credentials?.privateKeyPem.split("\n")[1] ?? "missing",
      credentials?.webhookSecret ?? "missing",
      credentials?.clientSecret ?? "missing",
      BASIC_AUTH_PASSWORD,
      ...github.tokens.map(token => token.token),
    ];
    expect(github.tokens.length).toBeGreaterThan(0);
    await h.api("GET", "/git/github/app");
    await h.api("GET", "/git/installations");
    expect(responses.length).toBeGreaterThan(50);
    for (const secret of secrets) for (const text of [...responses, ...logged]) expect(text).not.toContain(secret);
  });
});

describe("preview database seeds (M5-K, NTA-32, criterion 6 of spec M5 3.5)", () => {
  test("a preview copies the bound database, seeds it from prod-snapshot before the app starts, and drops it on close", async () => {
    const { project, environment, resource, repository } = await linkedProject();
    const db = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "db",
      name: "DB",
      spec: { type: "database", engine: "postgres", version: "18" },
    });
    expect(db.status).toBe(201);
    const dbDeployment = await h.api("POST", `/resources/${db.body.id}/deployments`, {});
    await settled(dbDeployment.body.id);
    const current = (await h.api("GET", `/resources/${resource.id}`)).body;
    const bound = await h.api(
      "PATCH",
      `/resources/${resource.id}`,
      { spec: { ...current.spec, bindings: [{ resourceId: db.body.id }] } },
      { "if-match": `"${current.specVersion}"` }
    );
    expect(bound.status).toBe(200);
    await h.api("PUT", `/projects/${project.id}/preview-policy`, { enabled: true, requireCiPass: false });
    const seedPolicy = await h.api("PUT", `/projects/${project.id}/preview-policy/seed`, {
      resourceSlug: "db",
      source: { kind: "prod-snapshot" },
    });
    expect(seedPolicy.body).toMatchObject({ resourceSlug: "db", source: { kind: "prod-snapshot" }, enabled: true });

    const transfers: { transfer: BackupTransfer; deployed: string[] }[] = [];
    h.agent.transferBackup = async (_key, transfer) => {
      transfers.push({
        transfer,
        deployed: h.agent.deployed.map(spec => `${spec.resource.slug}@${spec.environment.slug}`),
      });
      return { sizeBytes: 42 };
    };
    try {
      const head = await github.commit(repository.fullName, { branch: "seeded", files: { "s.txt": "1\n" } });
      const opened = github.payloads.pullRequest(repository.fullName, {
        action: "opened",
        number: 21,
        headSha: head,
        headRef: "seeded",
      });
      await deliver("pull_request", opened);
      await h.processGitEvents();
      const preview = (await h.api("GET", `/projects/${project.id}/environments`)).body.items.find(
        (entry: { slug: string }) => entry.slug === "pr-21"
      );
      const copies = (await h.api("GET", `/environments/${preview.id}/resources`)).body.items as {
        id: string;
        slug: string;
      }[];
      expect(copies.map(entry => entry.slug).toSorted()).toEqual(["db", "web"]);
      const app = copies.find(entry => entry.slug === "web");
      const previewDb = copies.find(entry => entry.slug === "db");
      const [appDeployment] = await deploymentsOf(app?.id ?? "");
      await settled(appDeployment?.id ?? "");

      // One snapshot of the production database, streamed into the preview's, before the app ran.
      expect(transfers).toHaveLength(1);
      const [{ transfer, deployed } = { transfer: undefined, deployed: [] }] = transfers;
      expect(transfer?.from).toMatchObject({ kind: "source", subject: { target: { kind: "postgres" } } });
      expect(transfer?.from.kind === "source" && transfer.from.subject.spec.environment.slug).toBe("production");
      expect(transfer?.to.kind === "source" && transfer.to.subject.spec.resource.id).toBe(previewDb?.id as string);
      expect(deployed).toContain("db@pr-21");
      expect(deployed).not.toContain("web@pr-21");
      expect(await h.repositories.previewSeeds.status(preview.id)).toBe("seeded");
      // The app gets the preview database's own DATABASE_URL, on its preview host, at apply time.
      const appSpec = h.agent.deployed.findLast(spec => spec.resource.id === app?.id);
      expect(appSpec?.secrets.find(secret => secret.key === "DATABASE_URL")?.secretRef.key).toBe(
        `resource/${previewDb?.id}/DATABASE_URL`
      );
      const url = h.agent.secrets.get(appDeployment?.id ?? "")?.DATABASE_URL ?? "";
      expect(url).toMatch(/^postgres:\/\/postgres:[^@]+@db\.pr-21:5432\/postgres$/);
      const clear = await h.repositories.variables.resolve({
        environmentId: preview.id,
        resourceId: previewDb?.id ?? "",
      });
      expect(clear.find(entry => entry.key === "DATABASE_URL")?.value).toBe(url);

      // A new head redeploys the app without seeding again.
      const next = await github.commit(repository.fullName, { branch: "seeded", files: { "s.txt": "2\n" } });
      await deliver("pull_request", {
        ...opened,
        action: "synchronize",
        pull_request: {
          ...(opened.pull_request as object),
          head: { ...(opened.pull_request as { head: object }).head, sha: next },
        },
      });
      await h.processGitEvents();
      const [second] = await deploymentsOf(app?.id ?? "");
      await settled(second?.id ?? "");
      expect(transfers).toHaveLength(1);

      // Closing the pull request removes the preview database with its volumes (I33).
      await deliver("pull_request", { ...opened, action: "closed" });
      await h.processGitEvents();
      await until(async () => (await h.api("GET", `/environments/${preview.id}`)).status === 404);
      expect(h.removed.filter(entry => entry.ref.resourceId === previewDb?.id).map(entry => entry.volumes)).toEqual([
        "delete-all",
      ]);
      expect((await h.api("GET", `/resources/${previewDb?.id}`)).status).toBe(404);
      expect((await h.api("GET", `/resources/${db.body.id}`)).status).toBe(200);
    } finally {
      delete h.agent.transferBackup;
    }
  });
});
