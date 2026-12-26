import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcornError, DEFAULT_ORGANIZATION_ID, LOCAL_SERVER_ID } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq, sql } from "drizzle-orm";
import { constraintName } from "@/errors";
import { createDeploymentStore } from "@/repositories/deployments";
import { createRepositories, createSecretCipher, productionSecretContext, type Repositories } from "@/repositories";
import {
  backupDestinations,
  backupPolicies,
  backupRuns,
  deploymentSecretSnapshots,
  edgeStatsHourly,
  manualCertificates,
  notificationChannels,
  notificationRules,
  previewPolicies,
  secretProviders,
  seedPolicies,
  variables,
} from "@/schema";
import { seedResource } from "./fixtures";

// Migration 20261226163505_production (spec M5 2): the M5 tables and their invariants, the frozen
// secrets of the pipeline (M5-B) and variables that reference a secret provider.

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

async function violation(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return constraintName(error) ?? constraintName((error as { cause?: unknown }).cause);
  }
  throw new Error("Expected a constraint violation");
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AcornError) return error.code;
    throw error;
  }
  throw new Error("Expected an AcornError");
}

const encrypted = (table: Parameters<typeof productionSecretContext>[0], id: string) =>
  cipher.encrypt('{"kind":"x"}', productionSecretContext(table, id, "settings"));

async function deployment() {
  const { resourceId, environmentId, projectId } = await seedResource(database.db);
  const store = createDeploymentStore(database.db);
  const record = await store.enqueue({
    resourceId,
    trigger: "cli",
    triggeredBy: "admin",
    sourceRef: { kind: "image", image: "traefik/whoami" },
  });
  return { deploymentId: record.id, resourceId, environmentId, projectId, store };
}

describe("production migration", () => {
  test("creates every table of spec M5 2", async () => {
    const rows = await database.db.execute<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public'`
    );
    const tables = new Set(rows.map(row => row.table_name));
    for (const table of [
      "secret_providers",
      "secret_provider_bindings",
      "deployment_secret_snapshots",
      "notification_channels",
      "notification_rules",
      "backup_destinations",
      "backup_policies",
      "backup_runs",
      "seed_policies",
      "manual_certificates",
      "edge_stats_hourly",
    ])
      expect(tables.has(table)).toBe(true);
  });

  test("settings that hold credentials only accept ciphertexts", async () => {
    const id = Bun.randomUUIDv7();
    const provider = { id, orgId: DEFAULT_ORGANIZATION_ID, kind: "vault", name: "vault" };
    expect(await violation(database.db.insert(secretProviders).values({ ...provider, settings: "token" }))).toBe(
      "secret_providers_settings_encrypted"
    );
    await database.db.insert(secretProviders).values({ ...provider, settings: encrypted("secret_providers", id) });
    expect(
      await violation(
        database.db
          .insert(secretProviders)
          .values({ ...provider, id: Bun.randomUUIDv7(), settings: encrypted("secret_providers", id) })
      )
    ).toBe("secret_providers_org_name_key");
    const channel = { id: Bun.randomUUIDv7(), orgId: DEFAULT_ORGANIZATION_ID, kind: "pushover", name: "phone" };
    expect(await violation(database.db.insert(notificationChannels).values({ ...channel, settings: "{}" }))).toBe(
      "notification_channels_settings_encrypted"
    );
  });

  test("notification rules follow known events only, and go with their channel", async () => {
    const channelId = Bun.randomUUIDv7();
    await database.db.insert(notificationChannels).values({
      id: channelId,
      orgId: DEFAULT_ORGANIZATION_ID,
      kind: "apprise",
      name: "ops",
      settings: encrypted("notification_channels", channelId),
    });
    const rule = { id: Bun.randomUUIDv7(), orgId: DEFAULT_ORGANIZATION_ID, channelId };
    expect(
      await violation(database.db.insert(notificationRules).values({ ...rule, events: ["deployment.queued"] }))
    ).toBe("notification_rules_events_valid");
    expect(await violation(database.db.insert(notificationRules).values({ ...rule, events: [] }))).toBe(
      "notification_rules_events_valid"
    );
    await database.db.insert(notificationRules).values({ ...rule, events: ["deployment.failed", "backup.failed"] });
    await database.db.delete(notificationChannels).where(eq(notificationChannels.id, channelId));
    expect(await database.db.select().from(notificationRules)).toEqual([]);
  });

  test("backups: one run in flight per policy, and a used destination cannot go", async () => {
    const { resourceId } = await seedResource(database.db);
    const destinationId = Bun.randomUUIDv7();
    await database.db.insert(backupDestinations).values({
      id: destinationId,
      orgId: DEFAULT_ORGANIZATION_ID,
      kind: "s3",
      name: "minio",
      location: "s3://acorn",
      settings: encrypted("backup_destinations", destinationId),
    });
    const policyId = Bun.randomUUIDv7();
    await database.db.insert(backupPolicies).values({
      id: policyId,
      resourceId,
      source: { kind: "volume", volume: "data" },
      destinationId,
      schedule: "0 3 * * *",
      retention: { count: 7 },
    });
    const run = { policyId, resourceId, trigger: "manual" };
    await database.db.insert(backupRuns).values({ ...run, id: Bun.randomUUIDv7() });
    expect(
      await violation(database.db.insert(backupRuns).values({ ...run, id: Bun.randomUUIDv7(), status: "running" }))
    ).toBe("backup_runs_one_in_flight_per_policy");
    expect(
      await violation(database.db.insert(backupRuns).values({ ...run, id: Bun.randomUUIDv7(), status: "succeeded" }))
    ).toBe("backup_runs_succeeded_has_key");
    expect(
      await violation(database.db.delete(backupDestinations).where(eq(backupDestinations.id, destinationId)))
    ).toBe("backup_policies_destination_id_backup_destinations_id_fkey");
  });

  test("a seed belongs to a preview policy", async () => {
    const { projectId } = await seedResource(database.db);
    const seed = { projectId, resourceSlug: "db", source: { kind: "prod-snapshot" as const } };
    expect(await violation(database.db.insert(seedPolicies).values(seed))).toBe(
      "seed_policies_project_id_preview_policies_project_id_fkey"
    );
    await database.db.insert(previewPolicies).values({ projectId, enabled: true });
    await database.db.insert(seedPolicies).values(seed);
    expect(await violation(database.db.insert(seedPolicies).values(seed))).toBe("seed_policies_pkey");
    await database.db.delete(seedPolicies);
    expect(await violation(database.db.insert(seedPolicies).values({ ...seed, resourceSlug: "Bad" }))).toBe(
      "seed_policies_resource_slug_format"
    );
  });

  test("manual certificates keep their key encrypted, edge statistics stay on the hour", async () => {
    const { resourceId } = await seedResource(database.db);
    const domain = await repositories.domains.attach(resourceId, { host: "shop.example.com", origin: "custom" });
    const certificate = {
      id: Bun.randomUUIDv7(),
      domainId: domain.id,
      hosts: ["shop.example.com"],
      subject: "CN=shop.example.com",
      issuer: "CN=Test CA",
      notBefore: new Date("2026-12-01T00:00:00Z"),
      notAfter: new Date("2027-03-01T00:00:00Z"),
      fingerprint: "a".repeat(64),
      certificatePem: "-----BEGIN CERTIFICATE-----",
    };
    expect(
      await violation(database.db.insert(manualCertificates).values({ ...certificate, keyPem: "-----BEGIN" }))
    ).toBe("manual_certificates_key_encrypted");
    const keyPem = cipher.encrypt("key", productionSecretContext("manual_certificates", certificate.id, "key_pem"));
    await database.db.insert(manualCertificates).values({ ...certificate, keyPem });

    const hour = { serverId: LOCAL_SERVER_ID, host: "shop.example.com", requests: 3 };
    expect(
      await violation(database.db.insert(edgeStatsHourly).values({ ...hour, hour: new Date("2026-12-26T10:30:00Z") }))
    ).toBe("edge_stats_hourly_hour_aligned");
    await database.db.insert(edgeStatsHourly).values({ ...hour, hour: new Date("2026-12-26T10:00:00Z") });
  });

  test("the lots' repositories are typed skeletons until they implement them", async () => {
    expect(await codeOf(repositories.secretProviders.list(DEFAULT_ORGANIZATION_ID))).toBe("NOT_IMPLEMENTED");
    expect(await codeOf(repositories.notificationRules.findById(Bun.randomUUIDv7()))).toBe("NOT_IMPLEMENTED");
    expect(await codeOf(repositories.backupRuns.findById(Bun.randomUUIDv7()))).toBe("NOT_IMPLEMENTED");
    expect(await codeOf(repositories.manualCertificates.expiringBefore(new Date()))).toBe("NOT_IMPLEMENTED");
    expect(await codeOf(repositories.edgeStats.purge(new Date()))).toBe("NOT_IMPLEMENTED");
  });
});

describe("frozen secrets of a deployment (M5-B)", () => {
  const ref = { provider: "01a2b215-0000-7000-8000-0000000000aa", key: "shop/db" };

  test("are written once, encrypted, and read back in clear for restart and rollback", async () => {
    const { deploymentId } = await deployment();
    const versions = await repositories.deploymentSecrets.write(deploymentId, [
      { key: "DB_PASSWORD", ref, value: "s3cr3t-value", version: "4" },
      { key: "TOKEN", ref: { provider: "acorn", key: "resource/r/TOKEN" }, value: "t0ken-value" },
    ]);
    expect(versions.map(entry => [entry.key, entry.version])).toEqual([
      ["DB_PASSWORD", "4"],
      ["TOKEN", expect.stringMatching(/^hmac:[0-9a-f]{16}$/)],
    ]);
    const rows = await database.db.select().from(deploymentSecretSnapshots);
    expect(JSON.stringify(rows)).not.toContain("s3cr3t-value");
    expect(await repositories.deploymentSecrets.read(deploymentId)).toEqual([
      { key: "DB_PASSWORD", ref, value: "s3cr3t-value", version: "4" },
      { key: "TOKEN", ref: { provider: "acorn", key: "resource/r/TOKEN" }, value: "t0ken-value" },
    ]);
    expect(await codeOf(repositories.deploymentSecrets.write(deploymentId, [{ key: "OTHER", ref, value: "x" }]))).toBe(
      "DEPLOYMENT_STATE_CONFLICT"
    );
    expect(await repositories.deploymentSecrets.read(Bun.randomUUIDv7())).toBeNull();
  });

  test("an unversioned value keeps the same fingerprint across deployments, and a rotation changes it", async () => {
    const first = await deployment();
    const second = await deployment();
    const third = await deployment();
    const [a] = await repositories.deploymentSecrets.write(first.deploymentId, [{ key: "K", ref, value: "same" }]);
    const [b] = await repositories.deploymentSecrets.write(second.deploymentId, [{ key: "K", ref, value: "same" }]);
    const [c] = await repositories.deploymentSecrets.write(third.deploymentId, [{ key: "K", ref, value: "rotated" }]);
    expect(a?.version).toBe(b?.version as string);
    expect(c?.version).not.toBe(a?.version as string);
  });

  test("refuse updates, and go with their deployment", async () => {
    const { deploymentId, resourceId } = await deployment();
    await repositories.deploymentSecrets.write(deploymentId, [{ key: "K", ref, value: "v", version: "1" }]);
    expect(
      await violation(
        database.db
          .update(deploymentSecretSnapshots)
          .set({ version: "2" })
          .where(eq(deploymentSecretSnapshots.deploymentId, deploymentId))
      )
    ).toBe("deployment_secret_snapshots_immutable");
    await database.db.execute(sql`delete from resources where id = ${resourceId}`);
    expect(await repositories.deploymentSecrets.versions(deploymentId)).toEqual([]);
  });
});

describe("variables that reference a secret provider (M5)", () => {
  test("store the reference and the mount path, never a value", async () => {
    const { environmentId, resourceId } = await seedResource(database.db);
    const ref = { provider: "01a2b215-0000-7000-8000-0000000000aa", key: "shop/db" };
    const listed = await repositories.variables.replace({ environmentId, resourceId }, [
      { key: "DB_PASSWORD", secretRef: ref, mountPath: "/run/secrets/db" },
      { key: "TOKEN", value: "t0ken", isSecret: true },
      { key: "LOG_LEVEL", value: "info" },
    ]);
    expect(listed.find(entry => entry.key === "DB_PASSWORD")).toMatchObject({
      isSecret: true,
      secretRef: ref,
      mountPath: "/run/secrets/db",
    });
    expect(listed.find(entry => entry.key === "DB_PASSWORD")).not.toHaveProperty("value");
    const resolved = await repositories.variables.resolve({ environmentId, resourceId });
    expect(resolved.find(entry => entry.key === "DB_PASSWORD")).toEqual({
      key: "DB_PASSWORD",
      value: "",
      isSecret: true,
      level: "resource",
      secretRef: ref,
      mountPath: "/run/secrets/db",
    });
    expect(resolved.find(entry => entry.key === "TOKEN")?.value).toBe("t0ken");
  });

  test("refuse a value beside a reference, and a mount path on a clear variable", async () => {
    const { environmentId, resourceId } = await seedResource(database.db);
    const ref = { provider: "acorn", key: "k" };
    expect(
      await codeOf(
        repositories.variables.replace({ environmentId, resourceId }, [{ key: "A", value: "x", secretRef: ref }])
      )
    ).toBe("VALIDATION_ERROR");
    expect(
      await codeOf(
        repositories.variables.replace({ environmentId, resourceId }, [{ key: "A", value: "x", mountPath: "/run/a" }])
      )
    ).toBe("VALIDATION_ERROR");
    const row = { id: Bun.randomUUIDv7(), environmentId, resourceId, key: "RAW", isSecret: true, secretRef: ref };
    expect(await violation(database.db.insert(variables).values({ ...row, value: "clear" }))).toBe(
      "variables_secret_ref_secret"
    );
    expect(
      await violation(
        database.db.insert(variables).values({ ...row, value: "", isSecret: false, secretRef: null, mountPath: "/x" })
      )
    ).toBe("variables_mount_path_secret");
  });
});
