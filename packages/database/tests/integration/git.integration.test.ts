import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcornError, WEBHOOK_DELIVERY_RETENTION_MS } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq, sql } from "drizzle-orm";
import { constraintName } from "@/errors";
import { createRepositories, createSecretCipher, gitSecretContext, type Repositories } from "@/repositories";
import {
  deployments,
  gitApps,
  gitInstallations,
  pendingTriggers,
  repositoryLinks,
  variables,
  webhookDeliveries,
} from "@/schema";
import { seedResource } from "./fixtures";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;
const cipher = createSecretCipher(new Uint8Array(32).fill(7));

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
    return constraintName(error);
  }
  throw new Error("Expected a constraint violation");
}

const SHA = "c".repeat(40);

async function seedInstallation(installationId = 77) {
  const appId = Bun.randomUUIDv7();
  const encrypted = (column: "private_key" | "webhook_secret" | "client_secret") =>
    cipher.encrypt(`clear-${column}`, gitSecretContext("git_apps", appId, column));
  await database.db.insert(gitApps).values({
    id: appId,
    provider: "github",
    appId: 12,
    slug: "ntacorn-test",
    htmlUrl: "https://github.com/apps/ntacorn-test",
    clientId: "Iv1.test",
    privateKey: encrypted("private_key"),
    webhookSecret: encrypted("webhook_secret"),
    clientSecret: encrypted("client_secret"),
  });
  await database.db.insert(gitInstallations).values({
    id: Bun.randomUUIDv7(),
    gitAppId: appId,
    installationId,
    accountLogin: "neotamia",
    accountType: "Organization",
  });
  return { appId, installationId };
}

describe("Git migration", () => {
  test("App secrets only accept ciphertexts of the instance key (M3-C)", async () => {
    const { appId } = await seedInstallation();
    const [row] = await database.db.select().from(gitApps).where(eq(gitApps.id, appId));
    expect(row?.privateKey.startsWith("enc:v1:")).toBe(true);
    expect(row?.privateKey).not.toContain("clear");
    expect(cipher.decrypt(row?.privateKey ?? "", gitSecretContext("git_apps", appId, "private_key"))).toBe(
      "clear-private_key"
    );
    expect(() => cipher.decrypt(row?.privateKey ?? "", gitSecretContext("git_apps", appId, "client_secret"))).toThrow(
      AcornError
    );
    expect(
      await violation(database.db.update(gitApps).set({ webhookSecret: "plain" }).where(eq(gitApps.id, appId)))
    ).toBe("git_apps_secrets_encrypted");
  });

  test("a single App per provider", async () => {
    await seedInstallation(77);
    expect(await violation(seedInstallation(78))).toBe("git_apps_provider_key");
  });

  test("a resource links one repository; uninstalling disconnects it (I30)", async () => {
    const { installationId } = await seedInstallation();
    const { resourceId } = await seedResource(database.db);
    const link = {
      resourceId,
      installationId,
      owner: "neotamia",
      repo: "sample-app",
      repoId: 4242,
      defaultBranch: "main",
    };
    await database.db.insert(repositoryLinks).values({ id: Bun.randomUUIDv7(), ...link });
    expect(await violation(database.db.insert(repositoryLinks).values({ id: Bun.randomUUIDv7(), ...link }))).toBe(
      "repository_links_resource_key"
    );
    // M3-K: the same repository serves another resource.
    const other = await seedResource(database.db);
    await database.db.insert(repositoryLinks).values({ id: Bun.randomUUIDv7(), ...link, resourceId: other.resourceId });
    expect(
      await violation(
        database.db.insert(repositoryLinks).values({
          id: Bun.randomUUIDv7(),
          ...link,
          resourceId: (await seedResource(database.db)).resourceId,
          installationId: 1,
        })
      )
    ).toBe("repository_links_installation_fkey");

    await database.db.delete(gitInstallations).where(eq(gitInstallations.installationId, installationId));
    expect(await database.db.select().from(repositoryLinks)).toEqual([]);
  });

  test("a pending trigger targets an environment or a pull request, once per resource and ref (I35)", async () => {
    const { resourceId, environmentId } = await seedResource(database.db);
    const expiresAt = new Date(Date.now() + 86_400_000);
    const push = { resourceId, environmentId, commitSha: SHA, ref: "refs/heads/main", reason: "push", expiresAt };
    await database.db.insert(pendingTriggers).values({ id: Bun.randomUUIDv7(), ...push });
    expect(await violation(database.db.insert(pendingTriggers).values({ id: Bun.randomUUIDv7(), ...push }))).toBe(
      "pending_triggers_resource_ref_key"
    );
    expect(
      await violation(
        database.db
          .insert(pendingTriggers)
          .values({ id: Bun.randomUUIDv7(), ...push, ref: "refs/pull/3/head", prNumber: 3, reason: "pull_request" })
      )
    ).toBe("pending_triggers_target");
    expect(
      await violation(
        database.db
          .insert(pendingTriggers)
          .values({ id: Bun.randomUUIDv7(), ...push, ref: "refs/heads/x", commitSha: "abc1234" })
      )
    ).toBe("pending_triggers_commit_format");
    await database.db.insert(pendingTriggers).values({
      id: Bun.randomUUIDv7(),
      resourceId,
      prNumber: 3,
      commitSha: SHA,
      ref: "refs/pull/3/head",
      reason: "pull_request",
      waitingFor: "approval",
      expiresAt,
    });
  });

  test("deployments accept the git_tag trigger", async () => {
    const { resourceId } = await seedResource(database.db);
    await database.db.insert(deployments).values({
      id: Bun.randomUUIDv7(),
      resourceId,
      revision: 1,
      trigger: "git_tag",
      triggeredBy: "github",
      sourceRef: { kind: "git", url: "https://github.com/neotamia/sample-app", ref: "refs/tags/v1.0.0" },
    });
  });

  test("variable profiles: a preview variable shares the key of a default one", async () => {
    const { environmentId } = await seedResource(database.db);
    await repositories.variables.replace({ environmentId }, [
      { key: "API_URL", value: "https://api" },
      { key: "TOKEN", value: "default-secret", isSecret: true },
    ]);
    const preview = await repositories.variables.replace({ environmentId, profile: "preview" }, [
      { key: "API_URL", value: "https://preview" },
      { key: "TOKEN", value: "preview-secret", isSecret: true },
    ]);
    expect(preview.map(variable => [variable.key, variable.value, variable.profile])).toEqual([
      ["API_URL", "https://preview", "preview"],
      ["TOKEN", undefined, "preview"],
    ]);
    // The default profile is untouched by a preview replace, and the resolve step reads it only.
    const defaults = await repositories.variables.list({ environmentId });
    expect(defaults.map(variable => [variable.key, variable.value, variable.profile])).toEqual([
      ["API_URL", "https://api", "default"],
      ["TOKEN", undefined, "default"],
    ]);
    const { resourceId } = await seedResource(database.db);
    const rows = await database.db.select().from(variables).where(eq(variables.environmentId, environmentId));
    expect(rows).toHaveLength(4);
    expect(
      (await repositories.variables.resolve({ environmentId, resourceId })).map(variable => [
        variable.key,
        variable.value,
      ])
    ).toEqual([
      ["API_URL", "https://api"],
      ["TOKEN", "default-secret"],
    ]);
    expect(
      await violation(
        database.db
          .insert(variables)
          .values({ id: Bun.randomUUIDv7(), environmentId, key: "X", value: "1", profile: "staging" })
      )
    ).toBe("variables_profile_valid");
  });
});

describe("webhook deliveries (I31)", () => {
  const delivery = { deliveryId: "8f0f3d40-0000-11ef-8000-000000000001", provider: "github", event: "push" } as const;

  test("a delivery id is recorded once; a redelivery is refused", async () => {
    expect(await repositories.webhookDeliveries.record(delivery)).toBe(true);
    expect(await repositories.webhookDeliveries.record(delivery)).toBe(false);
    expect(await repositories.webhookDeliveries.record({ ...delivery, deliveryId: "other" })).toBe(true);
  });

  test("a body already received under another id is a redelivery, until the retention (L10)", async () => {
    const body = { ...delivery, deliveryId: "8f0f3d40-0000-11ef-8000-0000000000b1", bodySha256: "b".repeat(64) };
    expect(await repositories.webhookDeliveries.record(body)).toBe(true);
    const replay = { ...body, deliveryId: "8f0f3d40-0000-11ef-8000-0000000000b2", event: "pull_request" };
    expect(await repositories.webhookDeliveries.record(replay)).toBe(false);
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        repositories.webhookDeliveries.record({ ...body, deliveryId: `replay-${index}`, bodySha256: "c".repeat(64) })
      )
    );
    expect(concurrent.filter(Boolean)).toHaveLength(1);
    await database.db
      .update(webhookDeliveries)
      .set({ receivedAt: new Date(Date.now() - WEBHOOK_DELIVERY_RETENTION_MS - 60_000) })
      .where(eq(webhookDeliveries.deliveryId, body.deliveryId));
    expect(await repositories.webhookDeliveries.record(replay)).toBe(true);
  });

  test("concurrent deliveries of one id get exactly one true", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => repositories.webhookDeliveries.record(delivery))
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("an id older than the retention counts as new again", async () => {
    await repositories.webhookDeliveries.record(delivery);
    await database.db
      .update(webhookDeliveries)
      .set({ receivedAt: new Date(Date.now() - WEBHOOK_DELIVERY_RETENTION_MS - 60_000) })
      .where(eq(webhookDeliveries.deliveryId, delivery.deliveryId));
    expect(await repositories.webhookDeliveries.record(delivery)).toBe(true);
    expect(await repositories.webhookDeliveries.record(delivery)).toBe(false);
  });

  test("release forgets a delivery so the redelivery is handled", async () => {
    await repositories.webhookDeliveries.record(delivery);
    await repositories.webhookDeliveries.release(delivery.deliveryId);
    expect(await repositories.webhookDeliveries.record(delivery)).toBe(true);
  });

  test("purge removes the deliveries past the retention", async () => {
    await repositories.webhookDeliveries.record(delivery);
    await repositories.webhookDeliveries.record({ ...delivery, deliveryId: "recent" });
    await database.db.execute(
      sql`update webhook_deliveries set received_at = now() - interval '8 days' where delivery_id = ${delivery.deliveryId}`
    );
    expect(await repositories.webhookDeliveries.purge()).toBe(1);
    expect((await database.db.select().from(webhookDeliveries)).map(row => row.deliveryId)).toEqual(["recent"]);
  });
});
