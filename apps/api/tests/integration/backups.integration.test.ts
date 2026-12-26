import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackupTransferRunner } from "@neotamia/ntacorn-backup/transfer";
import {
  AcornError,
  type AcornEvent,
  type BackupTransfer,
  type BackupTransferContext,
} from "@neotamia/ntacorn-contracts";
import { auditEvents, backupPolicies } from "@neotamia/ntacorn-database";
import { TEST_PRINCIPALS, createFakeBackupSource, projectMember } from "@neotamia/ntacorn-test-utils";
import { eq } from "drizzle-orm";
import type { Principal } from "@neotamia/ntacorn-contracts";
import { firstOf } from "@/auth/compose";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { TOKEN, WHOAMI, createHarness, seed, until, type Harness } from "./harness";

// Lot AD on PostgreSQL and Redis: destinations, policies, manual and scheduled runs on the agent of
// the resource's server, the retention, `backup.failed` for lot AC, restores (audited), the backup
// before a production deployment and the credentials of postgres databases. The agent runs the
// real transfer runner over fake sources and a local folder.

setDefaultTimeout(30_000);
const KEY = crypto.getRandomValues(new Uint8Array(32));
const DATABASE = { type: "database", engine: "postgres", version: "18" } as const;
const S3_SECRET = "s3-secret-access-key-value";

let h: Harness;
let folder: string;
const volume = createFakeBackupSource("volume", new TextEncoder().encode("volume archive"));
const postgres = createFakeBackupSource("postgres", new TextEncoder().encode("PGDMP dump"));
const runner = createBackupTransferRunner({ sources: { volume, postgres } });
/** Every transfer, with how many deploys the agent had applied when it ran. */
const transfers: { key: string; transfer: BackupTransfer; deployedBefore: number }[] = [];

/** Principals by bearer token, next to the administrator token. */
const principals = new Map<string, Principal>();
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  h = await createHarness({
    backups: { key: KEY },
    authenticator: firstOf(
      {
        async authenticate(request) {
          const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
          return principals.get(token) ?? null;
        },
      },
      createStaticTokenAuthenticator(TOKEN)
    ),
  });
  h.agent.transferBackup = async (key: string, transfer: BackupTransfer, ctx: BackupTransferContext) => {
    transfers.push({ key, transfer, deployedBefore: h.agent.deployed.length });
    return runner(transfer, ctx);
  };
  h.worker.start();
});
const folders: string[] = [];
afterAll(async () => {
  await h.close();
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "acorn-backups-api-"));
  folders.push(folder);
  transfers.length = 0;
  volume.restored.length = 0;
});

const eventsNamed = <Name extends AcornEvent["name"]>(name: Name) =>
  h.events.filter((event): event is Extract<AcornEvent, { name: Name }> => event.name === name);

async function deployed(resourceId: string): Promise<string> {
  const queued = await h.api("POST", `/resources/${resourceId}/deployments`, {});
  expect(queued.status).toBe(202);
  await until(async () => (await h.api("GET", `/deployments/${queued.body.id}`)).body.status === "active");
  return queued.body.id;
}

async function localPolicy(resourceId: string, extra: object = {}) {
  const destination = await h.api("POST", "/backup-destinations", {
    name: `disk-${crypto.randomUUID().slice(0, 6)}`,
    settings: { kind: "local", path: folder },
  });
  expect(destination.status).toBe(201);
  const policy = await h.api("POST", `/resources/${resourceId}/backup-policies`, {
    source: { kind: "volume", volume: "data" },
    destinationId: destination.body.id,
    schedule: "0 3 * * *",
    retention: { count: 2 },
    ...extra,
  });
  expect(policy.status).toBe(201);
  return policy.body;
}

async function runOf(policyId: string) {
  const started = await h.api("POST", `/backup-policies/${policyId}/run`);
  expect(started.status).toBe(202);
  await h.backups?.idle();
  return (await h.api("GET", `/backup-runs/${started.body.id}`)).body;
}

const objects = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .toSorted();

describe("destinations and policies", () => {
  test("a destination never shows its credentials; a policy checks its schedule and source", async () => {
    const created = await h.api("POST", "/backup-destinations", {
      name: "scaleway",
      settings: {
        kind: "s3",
        endpoint: "https://s3.fr-par.example",
        bucket: "acorn",
        prefix: "prod",
        accessKeyId: "access",
        secretAccessKey: S3_SECRET,
      },
    });
    expect(created).toMatchObject({ status: 201, body: { kind: "s3", location: "s3://acorn/prod" } });
    const listed = await h.api("GET", "/backup-destinations");
    expect(JSON.stringify([created.body, listed.body])).not.toContain(S3_SECRET);

    const { resource } = await seed(h);
    const base = {
      source: { kind: "volume", volume: "data" },
      destinationId: created.body.id,
      retention: { count: 1 },
    };
    const badCron = await h.api("POST", `/resources/${resource.id}/backup-policies`, {
      ...base,
      schedule: "61 * * * *",
    });
    expect(badCron).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const notDatabase = await h.api("POST", `/resources/${resource.id}/backup-policies`, {
      ...base,
      schedule: "@daily",
      source: { kind: "postgres" },
    });
    expect(notDatabase).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const policy = await h.api("POST", `/resources/${resource.id}/backup-policies`, { ...base, schedule: "@daily" });
    expect(policy.body).toMatchObject({ enabled: true, encrypt: false, preDeploy: false });
    expect(Date.parse(policy.body.nextRunAt)).toBeGreaterThan(Date.now());
    const disabled = await h.api("PATCH", `/backup-policies/${policy.body.id}`, { enabled: false });
    expect(disabled.body).not.toHaveProperty("nextRunAt");
    expect((await h.api("DELETE", `/backup-destinations/${created.body.id}`)).body.code).toBe("CONFIG_CONFLICT");
  });

  test("a postgres database gets a generated password and its connection URL, both secret", async () => {
    const { environment } = await seed(h);
    const db = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "db",
      name: "DB",
      spec: DATABASE,
    });
    expect(db.status).toBe(201);
    const variables = (await h.api("GET", `/resources/${db.body.id}/variables`)).body.items;
    expect(variables.map((entry: { key: string; isSecret: boolean }) => [entry.key, entry.isSecret])).toEqual([
      ["DATABASE_URL", true],
      ["POSTGRES_PASSWORD", true],
    ]);
    expect(JSON.stringify(variables)).not.toContain("postgres://");
    const clear = await h.repositories.variables.resolve({ environmentId: environment.id, resourceId: db.body.id });
    const password = clear.find(entry => entry.key === "POSTGRES_PASSWORD")?.value ?? "";
    expect(password.length).toBeGreaterThanOrEqual(32);
    expect(clear.find(entry => entry.key === "DATABASE_URL")?.value).toBe(
      `postgres://postgres:${password}@db.production:5432/postgres`
    );
  });
});

describe("runs", () => {
  test("a manual backup runs on the agent, encrypted, and the retention keeps the policy's count", async () => {
    const { resource } = await seed(h, WHOAMI);
    await deployed(resource.id);
    const policy = await localPolicy(resource.id, { encrypt: true });
    const runs = [];
    for (let index = 0; index < 3; index += 1) runs.push(await runOf(policy.id));
    expect(runs.map(run => run.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(runs[0]).toMatchObject({
      trigger: "manual",
      encrypted: true,
      key: `${resource.id}/${policy.id}/${runs[0].id}.tar.enc`,
    });
    expect(runs[0].sizeBytes).toBeGreaterThan("volume archive".length);
    // The key travels to the agent with the transfer; the object is written encrypted.
    expect(transfers[0]?.transfer.encryptionKey).toBe(Buffer.from(KEY).toString("base64"));
    const history = (await h.api("GET", `/backup-policies/${policy.id}/runs`)).body.items;
    expect(history.map((run: { id: string }) => run.id)).toEqual([runs[2].id, runs[1].id]);
    expect(objects(join(folder, resource.id, policy.id))).toEqual([`${runs[1].id}.tar.enc`, `${runs[2].id}.tar.enc`]);
    expect(eventsNamed("backup.succeeded").filter(event => event.payload.policyId === policy.id)).toHaveLength(3);
  });

  test("a failed backup records a safe error and emits backup.failed for the notifications", async () => {
    const { resource, environment, project } = await seed(h, WHOAMI);
    await deployed(resource.id);
    const policy = await localPolicy(resource.id);
    const content = volume.content;
    // oxlint-disable-next-line require-yield -- a source that fails before its first chunk
    volume.backup = async function* () {
      throw new AcornError("BACKUP_FAILED", "The volume could not be archived");
    };
    try {
      const run = await runOf(policy.id);
      expect(run).toMatchObject({ status: "failed", error: { code: "BACKUP_FAILED" } });
      expect(eventsNamed("backup.failed").at(-1)?.payload).toEqual({
        projectId: project.id,
        environmentId: environment.id,
        resourceId: resource.id,
        policyId: policy.id,
        runId: run.id,
        errorCode: "BACKUP_FAILED",
      });
    } finally {
      volume.backup = createFakeBackupSource("volume", content).backup;
    }
    // A resource that never ran has nothing to back up.
    const idle = await seed(h, WHOAMI);
    const unused = await localPolicy(idle.resource.id);
    expect(await runOf(unused.id)).toMatchObject({ status: "failed", error: { code: "BACKUP_FAILED" } });
  });

  test("a restore streams a run into a new volume of the resource, and is audited", async () => {
    const { resource } = await seed(h, WHOAMI);
    await deployed(resource.id);
    const policy = await localPolicy(resource.id, { encrypt: true });
    const run = await runOf(policy.id);
    const restored = await h.api("POST", `/backup-runs/${run.id}/restore`, { volume: "restored" });
    expect(restored).toMatchObject({ status: 202, body: { status: "accepted" } });
    await h.backups?.idle();
    expect(volume.restored.map(entry => [entry.subject.target, new TextDecoder().decode(entry.bytes)])).toEqual([
      [{ kind: "volume", volume: "restored" }, "volume archive"],
    ]);
    expect(eventsNamed("restore.succeeded").at(-1)?.payload).toMatchObject({ resourceId: resource.id, runId: run.id });
    await h.controlPlane.audit.idle();
    const audited = await h.database.db.select().from(auditEvents).where(eq(auditEvents.action, "backup.restored"));
    expect(audited.at(-1)).toMatchObject({ outcome: "success" });
    const postgresInVolume = await h.api("POST", `/backup-runs/${run.id}/restore`, { resourceId: Bun.randomUUIDv7() });
    expect(postgresInVolume.body.code).toBe("RESOURCE_NOT_FOUND");
  });

  test("a restore is authorized on the run's project and on its target, by project roles", async () => {
    const own = await seed(h, WHOAMI);
    const other = await seed(h, WHOAMI);
    await deployed(own.resource.id);
    const run = await runOf((await localPolicy(own.resource.id)).id);
    principals.set("own-admin", projectMember("project_admin", { projectId: own.project.id }));
    principals.set("other-admin", projectMember("project_admin", { projectId: other.project.id }));
    principals.set("own-viewer", projectMember("viewer", { projectId: own.project.id }));
    // An organization admin of another organization (several exist after M4-A).
    principals.set("foreign-admin", { ...TEST_PRINCIPALS.admin, orgId: Bun.randomUUIDv7() });
    const restore = (token: string, body: object) =>
      h.api("POST", `/backup-runs/${run.id}/restore`, body, bearer(token));

    // The run's own project decides: its admin restores, its viewer and another project's admin do not.
    expect((await h.api("GET", `/backup-runs/${run.id}`, undefined, bearer("own-viewer"))).status).toBe(200);
    expect((await h.api("GET", `/backup-runs/${run.id}`, undefined, bearer("other-admin"))).status).toBe(403);
    expect((await restore("own-viewer", { volume: "restored" })).status).toBe(403);
    expect((await restore("other-admin", { volume: "restored" })).status).toBe(403);
    expect((await restore("own-admin", { volume: "restored" })).status).toBe(202);
    await h.backups?.idle();
    // The target needs `manage` too: the run's admin cannot overwrite another project's resource.
    const elsewhere = await restore("own-admin", { resourceId: other.resource.id });
    expect(elsewhere).toMatchObject({ status: 403, body: { code: "FORBIDDEN" } });
    // A run of another organization is not found.
    expect((await restore("foreign-admin", { volume: "restored" })).body.code).toBe("NOT_FOUND");
  });
});

describe("schedules and pre-deployment backups", () => {
  test("the scheduler starts a due policy once per occurrence", async () => {
    const { resource } = await seed(h, WHOAMI);
    await deployed(resource.id);
    const policy = await localPolicy(resource.id, { schedule: "*/5 * * * *" });
    const due = new Date(Date.now() - 60_000);
    await h.database.db.update(backupPolicies).set({ nextRunAt: due }).where(eq(backupPolicies.id, policy.id));
    const now = new Date();
    const started = await h.backups?.tick(now);
    expect(started?.map(run => run.policyId)).toContain(policy.id);
    expect((await h.backups?.tick(now))?.map(run => run.policyId) ?? []).not.toContain(policy.id);
    await h.backups?.idle();
    const stored = (await h.api("GET", `/backup-policies/${policy.id}`)).body;
    expect(Date.parse(stored.lastRunAt)).toBe(now.getTime());
    expect(Date.parse(stored.nextRunAt)).toBeGreaterThan(now.getTime());
    const [run] = (await h.api("GET", `/backup-policies/${policy.id}/runs`)).body.items;
    expect(run).toMatchObject({ trigger: "schedule", status: "succeeded" });
  });

  test("a production deployment backs up the running revision before its apply", async () => {
    const { resource } = await seed(h, WHOAMI);
    await deployed(resource.id);
    const policy = await localPolicy(resource.id, { preDeploy: true });
    const before = h.agent.deployed.length;
    await deployed(resource.id);
    const [run] = (await h.api("GET", `/backup-policies/${policy.id}/runs`)).body.items;
    expect(run).toMatchObject({ trigger: "pre_deploy", status: "succeeded" });
    // The backup ran before the new revision reached the agent.
    expect(transfers.at(-1)?.deployedBefore).toBe(before);
    expect(h.agent.deployed.length).toBe(before + 1);
  });
});

/** A postgres database of a new project, with a backup policy. */
async function databasePolicy() {
  const { project, environment } = await seed(h);
  const db = await h.api("POST", `/environments/${environment.id}/resources`, {
    slug: "db",
    name: "DB",
    spec: DATABASE,
  });
  expect(db.status).toBe(201);
  const policy = await localPolicy(db.body.id, { source: { kind: "postgres" } });
  return { project, policy };
}

describe("preview seeds (security review)", () => {
  test("a seed restores a backup of the project itself, never one of another project", async () => {
    const mine = await databasePolicy();
    const theirs = await databasePolicy();
    const put = (source: object) =>
      h.api("PUT", `/projects/${mine.project.id}/preview-policy/seed`, { resourceSlug: "db", source });
    expect(await put({ kind: "s3", policyId: theirs.policy.id })).toMatchObject({
      status: 422,
      body: { code: "VALIDATION_ERROR" },
    });
    expect(await put({ kind: "s3", runId: crypto.randomUUID() })).toMatchObject({ status: 422 });
    expect((await put({ kind: "s3", policyId: mine.policy.id })).status).toBe(200);
  });
});
