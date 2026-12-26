import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_ORGANIZATION_ID, type BackupDestinationSettings } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq, sql } from "drizzle-orm";
import { createRepositories, createSecretCipher, type Repositories } from "@/repositories";
import { backupDestinations, backupRuns, environments, resources } from "@/schema";
import { seedResource } from "./fixtures";

// Repositories of lot AD: encrypted destinations, policies and their schedule, runs with one in
// flight per policy and their retention, seeds of preview policies and of preview environments.

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;

const S3: BackupDestinationSettings = {
  kind: "s3",
  endpoint: "http://127.0.0.1:18740",
  bucket: "acorn",
  accessKeyId: "access",
  secretAccessKey: "very-secret-key",
};

beforeAll(async () => {
  database = await createTestDatabase();
  repositories = createRepositories(database.db, { cipher: createSecretCipher(new Uint8Array(32).fill(7)) });
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

async function policyOf(resourceId: string, retention: { count?: number; maxAge?: string } = { count: 2 }) {
  const destination = await repositories.backupDestinations.create(DEFAULT_ORGANIZATION_ID, {
    name: `s3-${crypto.randomUUID().slice(0, 6)}`,
    settings: S3,
    location: "s3://acorn",
  });
  return repositories.backupPolicies.create(resourceId, {
    source: { kind: "volume", volume: "data" },
    destinationId: destination.id,
    schedule: "0 3 * * *",
    retention,
    nextRunAt: new Date("2026-12-27T03:00:00Z"),
  });
}

describe("backup destinations", () => {
  test("store their settings encrypted, show only the location, and stay while a policy uses them", async () => {
    const created = await repositories.backupDestinations.create(DEFAULT_ORGANIZATION_ID, {
      name: "minio",
      settings: S3,
      location: "s3://acorn",
    });
    expect(created).toMatchObject({ kind: "s3", name: "minio", location: "s3://acorn" });
    expect(JSON.stringify(created)).not.toContain("very-secret-key");
    const [row] = await database.db.select().from(backupDestinations).where(eq(backupDestinations.id, created.id));
    expect(row?.settings.startsWith("enc:v1:")).toBe(true);
    expect(row?.settings).not.toContain("very-secret-key");
    expect(await repositories.backupDestinations.settings(created.id)).toEqual(S3);

    await expect(
      repositories.backupDestinations.create(DEFAULT_ORGANIZATION_ID, { name: "minio", settings: S3, location: "x" })
    ).rejects.toMatchObject({ code: "SLUG_TAKEN" });
    await expect(
      repositories.backupDestinations.update(created.id, { settings: { kind: "local", path: "/srv" } })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const renamed = await repositories.backupDestinations.update(created.id, { name: "bucket" });
    expect(renamed.name).toBe("bucket");
    expect(await repositories.backupDestinations.list(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);

    const { resourceId } = await seedResource(database.db);
    await repositories.backupPolicies.create(resourceId, {
      source: { kind: "postgres" },
      destinationId: created.id,
      schedule: "@daily",
      retention: { count: 3 },
    });
    await expect(repositories.backupDestinations.remove(created.id)).rejects.toMatchObject({
      code: "CONFIG_CONFLICT",
    });
  });
});

describe("backup policies and runs", () => {
  test("a due policy is taken once per occurrence", async () => {
    const { resourceId } = await seedResource(database.db);
    const policy = await policyOf(resourceId);
    const now = new Date("2026-12-27T03:00:30Z");
    expect((await repositories.backupPolicies.due(now, 10)).map(entry => entry.id)).toEqual([policy.id]);
    const times = {
      lastRunAt: now,
      nextRunAt: new Date("2026-12-28T03:00:00Z"),
      previous: policy.nextRunAt as Date,
    };
    expect(await repositories.backupPolicies.scheduled(policy.id, times)).toBe(true);
    expect(await repositories.backupPolicies.scheduled(policy.id, times)).toBe(false);
    expect(await repositories.backupPolicies.due(now, 10)).toEqual([]);
    const updated = await repositories.backupPolicies.update(policy.id, { enabled: false, preDeploy: true });
    expect(updated).toMatchObject({ enabled: false, preDeploy: true, lastRunAt: now });
    expect(await repositories.backupPolicies.preDeploy(resourceId)).toEqual([]);
    await repositories.backupPolicies.update(policy.id, { enabled: true });
    expect((await repositories.backupPolicies.preDeploy(resourceId)).map(entry => entry.id)).toEqual([policy.id]);
  });

  test("one run in flight per policy, with its history", async () => {
    const { resourceId } = await seedResource(database.db);
    const policy = await policyOf(resourceId);
    const input = { policyId: policy.id, resourceId, trigger: "manual" as const, encrypted: true };
    const run = await repositories.backupRuns.start(input);
    expect(run).toMatchObject({ status: "queued", encrypted: true });
    expect(await repositories.backupRuns.start(input)).toBeNull();
    const running = await repositories.backupRuns.update(run?.id as string, { status: "running", key: "a.tar.enc" });
    expect(running.startedAt).toBeInstanceOf(Date);
    const done = await repositories.backupRuns.update(running.id, {
      status: "succeeded",
      sizeBytes: 1234,
      durationMs: 50,
    });
    expect(done).toMatchObject({ status: "succeeded", key: "a.tar.enc", sizeBytes: 1234, durationMs: 50 });
    expect(done.finishedAt).toBeInstanceOf(Date);
    const failed = await repositories.backupRuns.start(input);
    await repositories.backupRuns.update(failed?.id as string, {
      status: "failed",
      error: { code: "BACKUP_FAILED", message: "The volume could not be archived" },
    });
    expect((await repositories.backupRuns.list(policy.id)).map(entry => entry.status)).toEqual(["failed", "succeeded"]);
    expect(await repositories.backupRuns.findById(done.id)).toEqual(done);
  });

  test("retention keeps the count most recent and the young ones, never the last success", async () => {
    const { resourceId } = await seedResource(database.db);
    const policy = await policyOf(resourceId, { count: 2, maxAge: "48h" });
    const now = new Date("2026-12-27T12:00:00Z");
    const ids: string[] = [];
    for (const hoursAgo of [100, 50, 30, 10]) {
      const run = await repositories.backupRuns.start({
        policyId: policy.id,
        resourceId,
        trigger: "schedule",
        encrypted: false,
      });
      await repositories.backupRuns.update(run?.id as string, { status: "succeeded", key: `${hoursAgo}.tar` });
      await database.db
        .update(backupRuns)
        .set({ createdAt: new Date(now.getTime() - hoursAgo * 3_600_000) })
        .where(eq(backupRuns.id, run?.id as string));
      ids.push(run?.id as string);
    }
    // 100 h and 50 h: beyond the count of 2 and older than 48 h; oldest first.
    expect((await repositories.backupRuns.beyondRetention(policy.id, now)).map(entry => entry.key)).toEqual([
      "100.tar",
      "50.tar",
    ]);
    // Even past the age limit, the most recent success stays.
    const later = new Date(now.getTime() + 30 * 86_400_000);
    expect((await repositories.backupRuns.beyondRetention(policy.id, later)).map(entry => entry.key)).toEqual([
      "100.tar",
      "50.tar",
      "30.tar",
    ]);
    await repositories.backupRuns.remove(ids[0] as string);
    expect(await repositories.backupRuns.findById(ids[0] as string)).toBeNull();
  });

  test("runs left in flight by a stopped control plane fail as interrupted", async () => {
    const { resourceId } = await seedResource(database.db);
    const policy = await policyOf(resourceId);
    const run = await repositories.backupRuns.start({
      policyId: policy.id,
      resourceId,
      trigger: "manual",
      encrypted: false,
    });
    const [interrupted] = await repositories.backupRuns.failInterrupted();
    expect(interrupted).toMatchObject({ id: run?.id, status: "failed", error: { code: "INTERRUPTED" } });
  });
});

describe("preview seeds", () => {
  test("a seed policy creates the preview policy it hangs off", async () => {
    const { projectId } = await seedResource(database.db);
    expect(await repositories.seedPolicies.get(projectId)).toBeNull();
    const seed = await repositories.seedPolicies.put(projectId, {
      resourceSlug: "db",
      source: { kind: "prod-snapshot" },
    });
    expect(seed).toMatchObject({ projectId, resourceSlug: "db", enabled: true });
    expect((await repositories.previewPolicies.get(projectId)).enabled).toBe(false);
    const changed = await repositories.seedPolicies.put(projectId, {
      resourceSlug: "db",
      source: { kind: "s3", policyId: Bun.randomUUIDv7() },
      enabled: false,
    });
    expect(changed).toMatchObject({ source: { kind: "s3" }, enabled: false });
    await repositories.seedPolicies.remove(projectId);
    expect(await repositories.seedPolicies.get(projectId)).toBeNull();
  });

  test("an environment is seeded once; a failed or stale seed is taken again; it goes with the environment", async () => {
    const { environmentId } = await seedResource(database.db);
    expect(await repositories.previewSeeds.claim(environmentId, 60_000)).toBe("claimed");
    expect(await repositories.previewSeeds.claim(environmentId, 60_000)).toBe("seeding");
    await repositories.previewSeeds.release(environmentId, "failed");
    expect(await repositories.previewSeeds.claim(environmentId, 60_000)).toBe("claimed");
    // A seed left `seeding` longer than the stale delay was abandoned by a stopped control plane.
    await database.db.execute(sql`update preview_seeds set updated_at = now() - interval '2 hours'`);
    expect(await repositories.previewSeeds.claim(environmentId, 60_000)).toBe("claimed");
    await repositories.previewSeeds.release(environmentId, "seeded");
    expect(await repositories.previewSeeds.claim(environmentId, 60_000)).toBe("seeded");
    expect(await repositories.previewSeeds.status(environmentId)).toBe("seeded");
    await database.db.delete(resources).where(eq(resources.environmentId, environmentId));
    await database.db.delete(environments).where(eq(environments.id, environmentId));
    expect(await repositories.previewSeeds.status(environmentId)).toBeNull();
  });
});
