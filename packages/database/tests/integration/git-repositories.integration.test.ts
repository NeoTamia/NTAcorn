import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcornError, DEFAULT_PREVIEW_TTL, LOCAL_SERVER_ID, type GitRepository } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq } from "drizzle-orm";
import { createRepositories, createSecretCipher, type Repositories } from "@/repositories";
import { deployments, environments, gitApps, pendingTriggers, previewPolicies, variables } from "@/schema";
import { seedResource } from "./fixtures";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;
const cipher = createSecretCipher(new Uint8Array(32).fill(9));

beforeAll(async () => {
  database = await createTestDatabase();
  repositories = createRepositories(database.db, { cipher });
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const APP = {
  provider: "github",
  appId: 4242,
  slug: "ntacorn-test",
  htmlUrl: "https://github.com/apps/ntacorn-test",
  clientId: "Iv1.0123456789abcdef",
  ownerLogin: "neotamia",
  privateKeyPem: "-----BEGIN RSA PRIVATE KEY-----\nclear-key\n-----END RSA PRIVATE KEY-----\n",
  webhookSecret: "clear-webhook-secret",
  clientSecret: "clear-client-secret",
} as const;
const repo = (repoId: number, fullName: string): GitRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { repoId, owner, repo: name, fullName, private: false, defaultBranch: "main" };
};

async function caught(promise: Promise<unknown>): Promise<AcornError> {
  const error = await promise.catch((value: unknown) => value);
  if (!(error instanceof AcornError)) throw new Error(`Expected an AcornError, got ${String(error)}`);
  return error;
}

async function seedApp(installationId = 77) {
  const app = await repositories.gitApps.save(APP);
  const installation = await repositories.gitInstallations.upsert({
    gitAppId: app.id,
    installationId,
    accountLogin: "neotamia",
    accountType: "Organization",
    repositories: [repo(4242, "neotamia/sample-app")],
  });
  return { app, installation };
}

const LINK = { installationId: 77, owner: "neotamia", repo: "sample-app", repoId: 4242, defaultBranch: "main" };

describe("gitApps (M3-A, M3-C)", () => {
  test("stores the secrets encrypted, never returns them, and decrypts them for the provider", async () => {
    const app = await repositories.gitApps.save(APP);
    expect(app).toMatchObject({ provider: "github", appId: 4242, slug: "ntacorn-test", ownerLogin: "neotamia" });
    expect(JSON.stringify(app)).not.toContain("clear-");
    const [row] = await database.db.select().from(gitApps);
    for (const column of [row?.privateKey, row?.webhookSecret, row?.clientSecret]) {
      expect(column?.startsWith("enc:v1:")).toBe(true);
      expect(column).not.toContain("clear");
    }
    expect(await repositories.gitApps.get("github")).toEqual(app);
    expect(await repositories.gitApps.credentials("github")).toEqual({
      appId: 4242,
      clientId: APP.clientId,
      privateKeyPem: APP.privateKeyPem,
      webhookSecret: APP.webhookSecret,
      clientSecret: APP.clientSecret,
    });
  });

  test("a new App replaces the previous one, whose installations and links cascade", async () => {
    await seedApp();
    const { resourceId } = await seedResource(database.db);
    await repositories.repositoryLinks.put(resourceId, LINK);
    const replaced = await repositories.gitApps.save({ ...APP, appId: 5000 });
    expect((await repositories.gitApps.get("github"))?.id).toBe(replaced.id);
    expect(await repositories.gitInstallations.list()).toEqual([]);
    expect(await repositories.repositoryLinks.findByResource(resourceId)).toBeNull();
    expect(await repositories.gitApps.remove("github")).toBe(true);
    expect(await repositories.gitApps.remove("github")).toBe(false);
    expect(await repositories.gitApps.credentials("github")).toBeNull();
  });

  test("without the instance key the App is refused", async () => {
    const keyless = createRepositories(database.db);
    expect((await caught(keyless.gitApps.save(APP))).code).toBe("UNSUPPORTED");
  });
});

describe("gitInstallations", () => {
  test("upserts by GitHub installation id and keeps the repository cache", async () => {
    const { app, installation } = await seedApp();
    expect(installation).toMatchObject({ installationId: 77, accountLogin: "neotamia", gitAppId: app.id });
    const again = await repositories.gitInstallations.upsert({
      gitAppId: app.id,
      installationId: 77,
      accountLogin: "NeoTamia",
      accountType: "Organization",
    });
    expect(again.id).toBe(installation.id);
    expect(again.accountLogin).toBe("NeoTamia");
    expect(again.repositories).toEqual([repo(4242, "neotamia/sample-app")]);
    expect((await repositories.gitInstallations.findByRepository("NEOTAMIA", "Sample-App")).map(i => i.id)).toEqual([
      installation.id,
    ]);
    expect(await repositories.gitInstallations.findByRepository("neotamia", "other")).toEqual([]);
  });

  test("installation_repositories adds and removes cached repositories", async () => {
    await seedApp();
    const updated = await repositories.gitInstallations.updateRepositories(77, {
      added: [repo(5, "neotamia/api"), { ...repo(4242, "neotamia/sample-app"), private: true }],
      removed: [],
    });
    expect(updated?.repositories.map(entry => [entry.fullName, entry.private])).toEqual([
      ["neotamia/api", false],
      ["neotamia/sample-app", true],
    ]);
    const removed = await repositories.gitInstallations.updateRepositories(77, { removed: [4242] });
    expect(removed?.repositories.map(entry => entry.repoId)).toEqual([5]);
    expect(await repositories.gitInstallations.updateRepositories(1, { removed: [5] })).toBeNull();
  });

  test("suspend, unsuspend and removal, which disconnects the links", async () => {
    await seedApp();
    const at = new Date("2026-12-25T12:00:00.000Z");
    expect((await repositories.gitInstallations.setSuspended(77, at))?.suspendedAt).toEqual(at);
    expect((await repositories.gitInstallations.setSuspended(77, null))?.suspendedAt).toBeUndefined();
    const { resourceId } = await seedResource(database.db);
    await repositories.repositoryLinks.put(resourceId, LINK);
    expect(await repositories.gitInstallations.remove(77)).toBe(true);
    expect(await repositories.repositoryLinks.findByResource(resourceId)).toBeNull();
    expect(await repositories.gitInstallations.findByInstallationId(77)).toBeNull();
  });
});

describe("repositoryLinks (I30, M3-K)", () => {
  test("one link per resource, replaced in place; several resources per repository", async () => {
    await seedApp();
    const first = await seedResource(database.db);
    const second = await seedResource(database.db);
    const link = await repositories.repositoryLinks.put(first.resourceId, LINK);
    const replaced = await repositories.repositoryLinks.put(first.resourceId, { ...LINK, path: "apps/api" });
    expect(replaced.id).toBe(link.id);
    expect(replaced.path).toBe("apps/api");
    await repositories.repositoryLinks.put(second.resourceId, LINK);
    expect((await repositories.repositoryLinks.listByRepoId(4242)).map(entry => entry.resourceId)).toEqual([
      first.resourceId,
      second.resourceId,
    ]);
    expect(await repositories.repositoryLinks.findById(link.id)).toEqual(replaced);
    expect(await repositories.repositoryLinks.renameRepository(4242, { owner: "neotamia", repo: "shop" })).toBe(2);
    expect(await repositories.repositoryLinks.renameRepository(4242, { owner: "neotamia", repo: "shop" })).toBe(0);
    expect(await repositories.repositoryLinks.remove(first.resourceId)).toBe(true);
    expect(await repositories.repositoryLinks.findByResource(first.resourceId)).toBeNull();
  });

  test("an unknown installation or resource is refused with a stable code", async () => {
    await seedApp();
    const { resourceId } = await seedResource(database.db);
    expect((await caught(repositories.repositoryLinks.put(resourceId, { ...LINK, installationId: 1 }))).code).toBe(
      "REPOSITORY_NOT_ACCESSIBLE"
    );
    expect((await caught(repositories.repositoryLinks.put(Bun.randomUUIDv7(), LINK))).code).toBe("RESOURCE_NOT_FOUND");
  });
});

describe("projectInstallations (lot J7, M13)", () => {
  test("allow is idempotent and per project; deny removes the entry only; uninstalling cascades", async () => {
    await seedApp();
    const own = await seedResource(database.db);
    const other = await seedResource(database.db);
    expect(await repositories.projectInstallations.list(own.projectId)).toEqual([]);
    expect(await repositories.projectInstallations.isAllowed(own.projectId, 77)).toBe(false);
    const allowed = await repositories.projectInstallations.allow(own.projectId, 77);
    expect(allowed).toMatchObject({ projectId: own.projectId, installationId: 77, accountLogin: "neotamia" });
    expect(await repositories.projectInstallations.allow(own.projectId, 77)).toEqual(allowed);
    expect(await repositories.projectInstallations.list(own.projectId)).toEqual([allowed]);
    expect(await repositories.projectInstallations.isAllowed(own.projectId, 77)).toBe(true);
    expect(await repositories.projectInstallations.isAllowed(other.projectId, 77)).toBe(false);
    expect((await caught(repositories.projectInstallations.allow(own.projectId, 1))).code).toBe("NOT_FOUND");
    expect((await caught(repositories.projectInstallations.allow(Bun.randomUUIDv7(), 77))).code).toBe("NOT_FOUND");
    // A link made while it was allowed stays once it is denied.
    await repositories.repositoryLinks.put(own.resourceId, LINK);
    expect(await repositories.projectInstallations.deny(own.projectId, 77)).toBe(true);
    expect(await repositories.projectInstallations.deny(own.projectId, 77)).toBe(false);
    expect(await repositories.repositoryLinks.findByResource(own.resourceId)).not.toBeNull();
    await repositories.projectInstallations.allow(other.projectId, 77);
    expect(await repositories.gitInstallations.remove(77)).toBe(true);
    expect(await repositories.projectInstallations.list(other.projectId)).toEqual([]);
  });
});

describe("deployTriggers (NTA-21)", () => {
  test("create, list, update and remove; unique by resource, kind and pattern", async () => {
    const { resourceId, environmentId } = await seedResource(database.db);
    const trigger = await repositories.deployTriggers.create(resourceId, {
      kind: "branch",
      pattern: "main",
      environmentId,
    });
    expect(trigger).toMatchObject({ kind: "branch", pattern: "main", requireCiPass: true, enabled: true });
    expect(
      (await caught(repositories.deployTriggers.create(resourceId, { kind: "branch", pattern: "main", environmentId })))
        .code
    ).toBe("CONFIG_CONFLICT");
    await repositories.deployTriggers.create(resourceId, { kind: "tag", pattern: "main", environmentId });
    expect(
      (await caught(repositories.deployTriggers.create(resourceId, { kind: "tag", pattern: "a b", environmentId })))
        .code
    ).toBe("TRIGGER_PATTERN_INVALID");
    const updated = await repositories.deployTriggers.update(trigger.id, {
      pattern: "release/*",
      requireCiPass: false,
    });
    expect(updated).toMatchObject({ pattern: "release/*", requireCiPass: false });
    expect((await repositories.deployTriggers.listByResource(resourceId)).map(entry => entry.kind)).toEqual([
      "branch",
      "tag",
    ]);
    expect(await repositories.deployTriggers.update(Bun.randomUUIDv7(), { enabled: false })).toBeNull();
    expect(await repositories.deployTriggers.remove(trigger.id)).toBe(true);
    expect(await repositories.deployTriggers.findById(trigger.id)).toBeNull();
  });

  test("listForRepository returns the enabled triggers of the kind on the linked resources (M3-K)", async () => {
    await seedApp();
    const linked = await seedResource(database.db);
    const other = await seedResource(database.db);
    const unlinked = await seedResource(database.db);
    await repositories.repositoryLinks.put(linked.resourceId, LINK);
    await repositories.repositoryLinks.put(other.resourceId, LINK);
    const main = await repositories.deployTriggers.create(linked.resourceId, {
      kind: "branch",
      pattern: "main",
      environmentId: linked.environmentId,
    });
    await repositories.deployTriggers.create(other.resourceId, {
      kind: "branch",
      pattern: "*",
      environmentId: other.environmentId,
      enabled: false,
    });
    await repositories.deployTriggers.create(other.resourceId, {
      kind: "tag",
      pattern: "v*",
      environmentId: other.environmentId,
    });
    await repositories.deployTriggers.create(unlinked.resourceId, {
      kind: "branch",
      pattern: "main",
      environmentId: unlinked.environmentId,
    });
    const matched = await repositories.deployTriggers.listForRepository(4242, "branch");
    expect(matched.map(entry => [entry.trigger.id, entry.link.resourceId])).toEqual([[main.id, linked.resourceId]]);
    expect((await repositories.deployTriggers.listForRepository(4242, "tag")).map(e => e.trigger.pattern)).toEqual([
      "v*",
    ]);
  });
});

describe("previewPolicies (M3-F, M3-G)", () => {
  test("defaults without a row; the password is encrypted, never returned, and kept for the same user", async () => {
    const { projectId, environmentId } = await seedResource(database.db);
    expect(await repositories.previewPolicies.get(projectId)).toEqual({
      projectId,
      enabled: false,
      ttl: DEFAULT_PREVIEW_TTL,
      requireCiPass: true,
      maxConcurrent: 10,
    });
    const policy = await repositories.previewPolicies.put(projectId, {
      enabled: true,
      templateEnvironmentId: environmentId,
      ttl: "1h",
      basicAuth: { user: "review", password: "clear-password" },
      maxConcurrent: 2,
    });
    expect(policy).toMatchObject({ enabled: true, ttl: "1h", basicAuth: { user: "review" }, maxConcurrent: 2 });
    expect(JSON.stringify(policy)).not.toContain("clear-password");
    const [row] = await database.db.select().from(previewPolicies);
    expect(row?.basicAuth?.startsWith("enc:v1:")).toBe(true);
    expect(await repositories.previewPolicies.basicAuth(projectId)).toEqual({
      user: "review",
      password: "clear-password",
    });
    await repositories.previewPolicies.put(projectId, { enabled: true, basicAuth: { user: "review" } });
    expect((await repositories.previewPolicies.basicAuth(projectId))?.password).toBe("clear-password");
    expect(
      (await caught(repositories.previewPolicies.put(projectId, { enabled: true, basicAuth: { user: "other" } }))).code
    ).toBe("VALIDATION_ERROR");
    const cleared = await repositories.previewPolicies.put(projectId, { enabled: false, basicAuth: null });
    expect(cleared.basicAuth).toBeUndefined();
    expect(cleared.ttl).toBe(DEFAULT_PREVIEW_TTL);
    expect(await repositories.previewPolicies.basicAuth(projectId)).toBeNull();
  });
});

describe("pendingTriggers (M3-H, I34, I35)", () => {
  test("a new push of the same ref replaces the pending trigger and returns the one it replaced", async () => {
    const { resourceId, environmentId } = await seedResource(database.db);
    const expiresAt = new Date(Date.now() + 86_400_000);
    const base = {
      resourceId,
      environmentId,
      ref: "refs/heads/main",
      reason: "push",
      waitingFor: "ci",
      expiresAt,
    } as const;
    const first = await repositories.pendingTriggers.upsert({ ...base, commitSha: SHA });
    expect(first.replaced).toBeNull();
    const second = await repositories.pendingTriggers.upsert({ ...base, commitSha: OTHER_SHA });
    expect(second.replaced).toMatchObject({ id: first.pending.id, commitSha: SHA });
    expect(second.pending.id).not.toBe(first.pending.id);
    expect(await repositories.pendingTriggers.listByCommit(SHA)).toEqual([]);
    expect((await repositories.pendingTriggers.listByCommit(OTHER_SHA)).map(entry => entry.id)).toEqual([
      second.pending.id,
    ]);
    expect(await repositories.pendingTriggers.findById(second.pending.id)).toEqual(second.pending);
    expect(await repositories.pendingTriggers.take(second.pending.id)).toEqual(second.pending);
    expect(await repositories.pendingTriggers.take(second.pending.id)).toBeNull();
  });

  test("waiting lists, pull requests of a project and expiry", async () => {
    const { projectId, resourceId, environmentId } = await seedResource(database.db);
    const later = new Date(Date.now() + 86_400_000);
    await repositories.pendingTriggers.upsert({
      resourceId,
      environmentId,
      commitSha: SHA,
      ref: "refs/heads/main",
      reason: "push",
      waitingFor: "ci",
      expiresAt: new Date(Date.now() - 1_000),
    });
    const fork = await repositories.pendingTriggers.upsert({
      resourceId,
      prNumber: 7,
      commitSha: OTHER_SHA,
      ref: "refs/pull/7/head",
      reason: "pull_request",
      waitingFor: "approval",
      expiresAt: later,
    });
    expect((await repositories.pendingTriggers.listWaiting("approval")).map(entry => entry.id)).toEqual([
      fork.pending.id,
    ]);
    expect((await repositories.pendingTriggers.listPullRequests(projectId)).map(entry => entry.prNumber)).toEqual([7]);
    expect((await repositories.pendingTriggers.listPullRequests(Bun.randomUUIDv7())).length).toBe(0);
    const expired = await repositories.pendingTriggers.takeExpired();
    expect(expired.map(entry => entry.ref)).toEqual(["refs/heads/main"]);
    expect((await database.db.select().from(pendingTriggers)).length).toBe(1);
    expect((await repositories.pendingTriggers.takeExpired(new Date(later.getTime() + 1))).length).toBe(1);
  });
});

describe("externalDeployments (NTA-19)", () => {
  test("implements the reporter store: link of a deployment, find and save by deployment and provider", async () => {
    await seedApp();
    const { resourceId, environmentId } = await seedResource(database.db);
    const link = await repositories.repositoryLinks.put(resourceId, LINK);
    const deploymentId = Bun.randomUUIDv7();
    await database.db.insert(deployments).values({
      id: deploymentId,
      resourceId,
      revision: 1,
      trigger: "git_push",
      triggeredBy: "github",
      sourceRef: { kind: "git", url: "https://github.com/neotamia/sample-app", ref: SHA, commitSha: SHA },
    });
    expect(await repositories.externalDeployments.linkForDeployment(deploymentId)).toEqual(link);
    expect(await repositories.externalDeployments.find(deploymentId, "github")).toBeNull();
    const saved = await repositories.externalDeployments.save({
      deploymentId,
      provider: "github",
      externalId: "9001",
      environmentName: "production",
      lastState: "queued",
    });
    const updated = await repositories.externalDeployments.save({ ...saved, lastState: "success" });
    expect(updated).toMatchObject({ externalId: "9001", lastState: "success" });
    expect(await repositories.externalDeployments.find(deploymentId, "github")).toEqual(updated);
    expect((await repositories.externalDeployments.listByEnvironment(environmentId, "github")).length).toBe(1);
    expect(await repositories.externalDeployments.linkForDeployment(Bun.randomUUIDv7())).toBeNull();
  });
});

describe("preview environments and variable profiles", () => {
  test("createPreview counts the project's previews under its lock (maxConcurrent)", async () => {
    const { projectId } = await seedResource(database.db);
    const input = (n: number) => ({
      slug: `pr-${n}`,
      name: `PR #${n}`,
      serverId: LOCAL_SERVER_ID,
      preview: { pullRequest: n, ref: "feature", sha: SHA },
      expiresAt: new Date(Date.now() + 3_600_000),
      maxConcurrent: 2,
    });
    const results = await Promise.allSettled(
      [1, 2, 3].map(n => repositories.environments.createPreview(projectId, input(n)))
    );
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(2);
    const refused = results.find(result => result.status === "rejected");
    expect((refused as PromiseRejectedResult).reason.code).toBe("PREVIEW_LIMIT_REACHED");
    const previews = await repositories.environments.listPreviews(projectId);
    expect(previews.every(entry => entry.kind === "preview")).toBe(true);
    const first = previews[0];
    if (!first) throw new Error("no preview");
    expect(await repositories.environments.findBySlug(projectId, first.slug)).toEqual(first);
    const touched = await repositories.environments.touchPreview(first.id, {
      preview: { pullRequest: first.preview?.pullRequest ?? 1, ref: "feature", sha: OTHER_SHA },
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect(touched?.preview?.sha).toBe(OTHER_SHA);
    expect((await repositories.environments.listExpiredPreviews()).map(entry => entry.id)).toEqual([first.id]);
    await database.db.update(environments).set({ status: "deleting" }).where(eq(environments.id, first.id));
    expect(await repositories.environments.listExpiredPreviews()).toEqual([]);
  });

  test("resolve overlays the preview profile in preview environments; copy encrypts secrets again", async () => {
    const template = await seedResource(database.db);
    await repositories.variables.replace({ environmentId: template.environmentId }, [
      { key: "API_URL", value: "https://api" },
      { key: "LOG_LEVEL", value: "info" },
      { key: "TOKEN", value: "default-secret", isSecret: true },
    ]);
    await repositories.variables.replace({ environmentId: template.environmentId, profile: "preview" }, [
      { key: "API_URL", value: "https://preview" },
      { key: "TOKEN", value: "preview-secret", isSecret: true },
    ]);
    await repositories.variables.replace({ environmentId: template.environmentId, resourceId: template.resourceId }, [
      { key: "LOG_LEVEL", value: "debug" },
    ]);
    const values = async (scope: { environmentId: string; resourceId: string; preview?: boolean }) =>
      (await repositories.variables.resolve(scope))
        .map(variable => [variable.level, variable.key, variable.value])
        .toSorted((a, b) => `${a[1]}/${a[0]}`.localeCompare(`${b[1]}/${b[0]}`));
    expect(await values({ ...template, preview: true })).toEqual([
      ["environment", "API_URL", "https://preview"],
      ["environment", "LOG_LEVEL", "info"],
      ["resource", "LOG_LEVEL", "debug"],
      ["environment", "TOKEN", "preview-secret"],
    ]);
    expect(await values(template)).toEqual([
      ["environment", "API_URL", "https://api"],
      ["environment", "LOG_LEVEL", "info"],
      ["resource", "LOG_LEVEL", "debug"],
      ["environment", "TOKEN", "default-secret"],
    ]);

    const preview = await seedResource(database.db);
    for (const profile of ["default", "preview"] as const)
      await repositories.variables.copy(
        { environmentId: template.environmentId, profile },
        { environmentId: preview.environmentId, profile }
      );
    expect(
      await repositories.variables.copy(
        { environmentId: template.environmentId, resourceId: template.resourceId },
        { environmentId: preview.environmentId, resourceId: preview.resourceId }
      )
    ).toBe(1);
    expect(await values({ ...preview, preview: true })).toEqual(await values({ ...template, preview: true }));
    const copied = await database.db.select().from(variables).where(eq(variables.environmentId, preview.environmentId));
    const templateRows = await database.db
      .select()
      .from(variables)
      .where(eq(variables.environmentId, template.environmentId));
    const secret = (rows: typeof copied) => rows.find(row => row.key === "TOKEN" && row.profile === "default")?.value;
    expect(secret(copied)).not.toBe(secret(templateRows));
  });
});
