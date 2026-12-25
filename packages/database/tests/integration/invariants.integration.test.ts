import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createDeploymentStore } from "@/repositories/deployments";
import { constraintName } from "@/errors";
import { deployments, domainAttachments, resources, variables } from "@/schema";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import type { DeploymentSpec, DeploymentStore } from "@neotamia/ntacorn-contracts";
import { runtimeProjectName } from "@neotamia/ntacorn-contracts";
import { seedResource, whoami } from "./fixtures";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let store: DeploymentStore;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createDeploymentStore(database.db);
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

/** Resolves to the name of the violated constraint. */
async function violation(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return constraintName(error);
  }
  throw new Error("Expected a constraint violation");
}

const enqueue = (resourceId: string) =>
  store.enqueue({
    resourceId,
    trigger: "cli",
    triggeredBy: "admin",
    sourceRef: { kind: "image", image: "traefik/whoami" },
  });

function snapshot(
  ids: { projectId: string; environmentId: string; resourceId: string },
  deploymentId: string
): DeploymentSpec {
  return {
    schemaVersion: 1,
    instanceId: "0194f5a0-0000-7000-8000-000000000000",
    deploymentId,
    revision: 1,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "web", type: "application" },
    strategy: "recreate",
    runtimeProject: runtimeProjectName(ids.resourceId),
    services: [
      {
        key: "web",
        image: { ref: "traefik/whoami" },
        env: [],
        ports: [],
        networks: [{ key: "app", aliases: ["web.production", "web"] }],
        volumes: [],
        secrets: [],
        restart: "unless-stopped",
        labels: {},
      },
    ],
    networks: [{ key: "app", name: "acorn-e-x", scope: "environment", labels: {} }],
    volumes: [],
    secrets: [],
  };
}

/** Runs a deployment from queued to active through the store. */
async function activate(ids: Awaited<ReturnType<typeof seedResource>>) {
  const deployment = await enqueue(ids.resourceId);
  expect(await store.claim(deployment.id, "worker-1", 60_000)).not.toBeNull();
  await store.writeSnapshot(deployment.id, { spec: snapshot(ids, deployment.id), specHash: "hash" });
  await store.transition(deployment.id, "preparing", "starting");
  await store.transition(deployment.id, "starting", "verifying");
  return { deployment, result: await store.activate(deployment.id) };
}

describe("revisions (I5)", () => {
  test("are allocated atomically and strictly increase under concurrency", async () => {
    const { resourceId } = await seedResource(database.db);
    const created = await Promise.all(Array.from({ length: 10 }, () => enqueue(resourceId)));
    expect(created.map(entry => entry.revision).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const [resource] = await database.db.select().from(resources);
    expect(resource?.lastRevision).toBe(10);
  });

  test("are unique per resource", async () => {
    const { resourceId } = await seedResource(database.db);
    const first = await enqueue(resourceId);
    expect(
      await violation(
        database.db.insert(deployments).values({
          id: Bun.randomUUIDv7(),
          resourceId,
          revision: first.revision,
          trigger: "cli",
          triggeredBy: "admin",
          sourceRef: first.sourceRef,
        })
      )
    ).toBe("deployments_resource_revision_key");
  });

  test("fail for an unknown resource", async () => {
    await expect(enqueue(Bun.randomUUIDv7())).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  });
});

describe("one deployment in flight per resource (I4)", () => {
  test("concurrent claims let exactly one through, in revision order", async () => {
    const { resourceId } = await seedResource(database.db);
    const queued = [];
    for (let index = 0; index < 4; index += 1) queued.push(await enqueue(resourceId));
    const claims = await Promise.all(queued.map(entry => store.claim(entry.id, "worker", 60_000)));
    expect(claims.filter(Boolean).map(entry => entry?.revision)).toEqual([1]);

    await store.transition(queued[0]!.id, "preparing", "failed", { error: { code: "BUILD_FAILED", message: "boom" } });
    expect(await store.claim(queued[2]!.id, "worker", 60_000)).toBeNull();
    expect((await store.claim(queued[1]!.id, "worker", 60_000))?.status).toBe("preparing");
  });

  test("other resources are independent", async () => {
    const a = await seedResource(database.db);
    const b = await seedResource(database.db);
    const [first, second] = await Promise.all([enqueue(a.resourceId), enqueue(b.resourceId)]);
    expect(await store.claim(first.id, "w", 60_000)).not.toBeNull();
    expect(await store.claim(second.id, "w", 60_000)).not.toBeNull();
  });

  test("the partial unique index rejects a second in-flight row", async () => {
    const { resourceId } = await seedResource(database.db);
    const [first, second] = [await enqueue(resourceId), await enqueue(resourceId)];
    await store.claim(first.id, "w", 60_000);
    expect(
      await violation(
        database.db
          .update(deployments)
          .set({ status: "building" })
          .where(sql`${deployments.id} = ${second.id}`)
      )
    ).toBe("deployments_one_in_flight_per_resource");
  });
});

describe("one active deployment per resource (I3)", () => {
  test("activating supersedes the previous active deployment", async () => {
    const ids = await seedResource(database.db);
    const first = await activate(ids);
    expect(first.result).toEqual({ superseded: null });
    const second = await activate(ids);
    expect(second.result).toEqual({ superseded: first.deployment.id });
    expect((await store.get(first.deployment.id))?.status).toBe("superseded");
    expect((await store.get(second.deployment.id))?.status).toBe("active");
  });

  test("the partial unique index rejects a second active row", async () => {
    const ids = await seedResource(database.db);
    await activate(ids);
    const other = await enqueue(ids.resourceId);
    await database.db
      .update(deployments)
      .set({ spec: snapshot(ids, other.id), specHash: "h" })
      .where(sql`${deployments.id} = ${other.id}`);
    expect(
      await violation(
        database.db
          .update(deployments)
          .set({ status: "active" })
          .where(sql`${deployments.id} = ${other.id}`)
      )
    ).toBe("deployments_one_active_per_resource");
  });
});

describe("frozen snapshot (I6)", () => {
  test("is written once through the store", async () => {
    const ids = await seedResource(database.db);
    const deployment = await enqueue(ids.resourceId);
    await store.writeSnapshot(deployment.id, { spec: snapshot(ids, deployment.id), specHash: "hash" });
    await expect(
      store.writeSnapshot(deployment.id, { spec: snapshot(ids, deployment.id), specHash: "other" })
    ).rejects.toMatchObject({ code: "DEPLOYMENT_STATE_CONFLICT" });
    await store.writeArtifact(deployment.id, { imageRef: "traefik/whoami" });
    await expect(store.writeArtifact(deployment.id, { imageRef: "other" })).rejects.toMatchObject({
      code: "DEPLOYMENT_STATE_CONFLICT",
    });
  });

  test("is protected by a trigger against direct updates", async () => {
    const ids = await seedResource(database.db);
    const deployment = await enqueue(ids.resourceId);
    await store.writeSnapshot(deployment.id, { spec: snapshot(ids, deployment.id), specHash: "hash" });
    expect(
      await violation(
        database.db
          .update(deployments)
          .set({ specHash: "tampered" })
          .where(sql`${deployments.id} = ${deployment.id}`)
      )
    ).toBe("deployments_snapshot_immutable");
    // Other columns still change.
    await store.transition(deployment.id, "queued", "cancelled");
    expect((await store.get(deployment.id))?.specHash).toBe("hash");
  });

  test("rejects documents that do not match their contract", async () => {
    const ids = await seedResource(database.db);
    const deployment = await enqueue(ids.resourceId);
    await expect(
      store.writeSnapshot(deployment.id, {
        spec: { ...snapshot(ids, deployment.id), schemaVersion: 2 } as never,
        specHash: "h",
      })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  test("is required before a deployment starts", async () => {
    const ids = await seedResource(database.db);
    const deployment = await enqueue(ids.resourceId);
    await store.claim(deployment.id, "w", 60_000);
    expect(await violation(store.transition(deployment.id, "preparing", "starting"))).toBe(
      "deployments_snapshot_before_start"
    );
  });
});

describe("state machine and leases", () => {
  test("refuses transitions outside the table or from a stale status", async () => {
    const ids = await seedResource(database.db);
    const deployment = await enqueue(ids.resourceId);
    await expect(store.transition(deployment.id, "queued", "verifying")).rejects.toMatchObject({
      code: "DEPLOYMENT_STATE_CONFLICT",
    });
    await expect(store.transition(deployment.id, "preparing", "building")).rejects.toMatchObject({
      code: "DEPLOYMENT_STATE_CONFLICT",
    });
  });

  test("expired leases fail with INTERRUPTED and live ones renew", async () => {
    const ids = await seedResource(database.db);
    const deployment = await enqueue(ids.resourceId);
    await store.claim(deployment.id, "worker-1", 60_000);
    expect(await store.renewLease(deployment.id, "worker-1", 60_000)).toBe(true);
    expect(await store.renewLease(deployment.id, "worker-2", 60_000)).toBe(false);
    expect(await store.failExpiredLeases(new Date())).toEqual([]);
    const interrupted = await store.failExpiredLeases(new Date(Date.now() + 120_000));
    expect(interrupted.map(entry => [entry.id, entry.status, entry.error?.code])).toEqual([
      [deployment.id, "failed", "INTERRUPTED"],
    ]);
    expect(interrupted[0]?.leaseOwner).toBeUndefined();
    expect(await store.renewLease(deployment.id, "worker-1", 60_000)).toBe(false);
  });

  test("records events and lists queued deployments in order", async () => {
    const ids = await seedResource(database.db);
    const first = await enqueue(ids.resourceId);
    const second = await enqueue(ids.resourceId);
    await store.appendEvent(first.id, { type: "status_changed", fromStatus: "queued", toStatus: "preparing" });
    expect((await store.listQueued(10)).map(entry => entry.id)).toEqual([first.id, second.id]);
  });
});

describe("domains (I7, I8, I9)", () => {
  const attach = (resourceId: string, host: string, extra: Partial<typeof domainAttachments.$inferInsert> = {}) =>
    database.db
      .insert(domainAttachments)
      .values({ id: Bun.randomUUIDv7(), resourceId, host, origin: "custom", ...extra });

  test("a host belongs to one resource of the instance, in lowercase", async () => {
    const a = await seedResource(database.db);
    const b = await seedResource(database.db);
    await attach(a.resourceId, "acme.com");
    expect(await violation(attach(b.resourceId, "acme.com"))).toBe("domain_attachments_host_key");
    expect(await violation(attach(b.resourceId, "Acme.fr"))).toBe("domain_attachments_host_lowercase");
  });

  test("at most one primary domain per resource", async () => {
    const { resourceId } = await seedResource(database.db);
    await attach(resourceId, "a.com", { isPrimary: true });
    await attach(resourceId, "b.com");
    expect(await violation(attach(resourceId, "c.com", { isPrimary: true }))).toBe("domain_attachments_one_primary");
  });

  test("a domain does not redirect to itself", async () => {
    const { resourceId } = await seedResource(database.db);
    expect(await violation(attach(resourceId, "a.com", { redirectTo: "a.com" }))).toBe(
      "domain_attachments_no_self_redirect"
    );
  });
});

describe("variables (I14)", () => {
  test("keys follow the env key format and never use the ACORN_ prefix", async () => {
    const { environmentId } = await seedResource(database.db);
    const insert = (key: string) =>
      database.db.insert(variables).values({ id: Bun.randomUUIDv7(), environmentId, key, value: "x" });
    await insert("DATABASE_URL");
    expect(await violation(insert("ACORN_URL"))).toBe("variables_key_not_reserved");
    expect(await violation(insert("1BAD"))).toBe("variables_key_format");
    expect(await violation(insert("DATABASE_URL"))).toBe("variables_scope_key");
  });
});

describe("resources (I1, I15)", () => {
  test("the spec type matches the type column and slugs are DNS labels", async () => {
    const { environmentId } = await seedResource(database.db);
    const insert = (slug: string, type: string) =>
      database.db
        .insert(resources)
        .values({ id: Bun.randomUUIDv7(), environmentId, slug, name: "x", type, spec: whoami });
    expect(await violation(insert("api", "container"))).toBe("resources_spec_type_matches");
    expect(await violation(insert("Bad_Slug", "application"))).toBe("resources_slug_format");
    expect(await violation(insert("web", "application"))).toBe("resources_environment_slug_key");
  });
});
