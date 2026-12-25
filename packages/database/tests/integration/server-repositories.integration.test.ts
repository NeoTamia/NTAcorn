import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { LOCAL_SERVER_ID, platformHostname } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq } from "drizzle-orm";
import { createRepositories, type Repositories } from "@/repositories";
import { createDeploymentStore } from "@/repositories/deployments";
import { deployments, domainAttachments, environments, projects } from "@/schema";
import { seedResource, whoami } from "./fixtures";

// Repositories of lot M (spec M2 2.2, 2.3, 5): server lifecycle, environment moves (I20, I21, M2-F)
// and the certificate state of domains (NTA-84).

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;

beforeAll(async () => {
  database = await createTestDatabase();
  repositories = createRepositories(database.db);
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
  await repositories.instance.ensure({ baseDomain: "ntacorn.localhost" });
});
afterAll(async () => {
  await database.client.end();
});

let counter = 0;
const remoteServer = (baseDomain?: string) =>
  repositories.servers.create({ slug: `node-${(counter += 1)}`, name: "Node", ...(baseDomain ? { baseDomain } : {}) });

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("servers", () => {
  test("a remote server is created pending, listed after the local one, and found by slug", async () => {
    const server = await remoteServer("node.example.test");
    expect(server).toMatchObject({ kind: "remote", status: "pending", baseDomain: "node.example.test" });
    expect(server).not.toHaveProperty("endpoint");
    expect((await repositories.servers.list()).map(entry => entry.id)).toEqual([LOCAL_SERVER_ID, server.id]);
    expect((await repositories.servers.getBySlug(server.slug))?.id).toBe(server.id);
    expect(await code(repositories.servers.create({ slug: server.slug, name: "Again" }))).toBe("SLUG_TAKEN");
    expect(await code(repositories.servers.create({ slug: "local", name: "Again" }))).toBe("SLUG_TAKEN");
  });

  test("transitions follow SERVER_TRANSITIONS and the expected current status", async () => {
    const server = await remoteServer();
    expect(await code(repositories.servers.transition(server.id, "pending", "offline"))).toBe("CONFIG_CONFLICT");
    expect(await repositories.servers.transition(server.id, "offline", "online")).toBeNull();
    const online = await repositories.servers.transition(server.id, "pending", "online");
    expect(online?.status).toBe("online");
    // A concurrent heartbeat that read `pending` loses.
    expect(await repositories.servers.transition(server.id, "pending", "online")).toBeNull();
    expect((await repositories.servers.transition(server.id, "online", "offline"))?.status).toBe("offline");
    expect((await repositories.servers.transition(server.id, "offline", "online"))?.status).toBe("online");
  });

  test("a join pins the identity, a heartbeat records what the agent reports", async () => {
    const server = await remoteServer();
    const pinned = await repositories.servers.setIdentity(server.id, {
      endpoint: "https://10.0.0.2:7443",
      certificateFingerprint: "a".repeat(64),
      agentVersion: "0.1.0",
    });
    expect(pinned).toMatchObject({ endpoint: "https://10.0.0.2:7443", certificateFingerprint: "a".repeat(64) });
    expect(
      await repositories.servers.setIdentity(LOCAL_SERVER_ID, { certificateFingerprint: "b".repeat(64) })
    ).toBeNull();
    const expiresAt = new Date("2027-03-01T00:00:00.000Z");
    const seen = await repositories.servers.markSeen(server.id, {
      dockerVersion: "29.0.0",
      certificateExpiresAt: expiresAt,
    });
    expect(seen).toMatchObject({ agentVersion: "0.1.0", dockerVersion: "29.0.0", certificateExpiresAt: expiresAt });
    expect(seen?.lastSeenAt).toBeInstanceOf(Date);
  });

  test("updates name and base domain; null clears the base domain", async () => {
    const server = await remoteServer("node.example.test");
    const updated = await repositories.servers.update(server.id, { name: "Renamed", baseDomain: null });
    expect(updated).toMatchObject({ name: "Renamed" });
    expect(updated).not.toHaveProperty("baseDomain");
    expect(await repositories.servers.update(Bun.randomUUIDv7(), { name: "x" })).toBeNull();
  });

  test("removal: the local server is refused, a server in use is SERVER_IN_USE, an unused one goes", async () => {
    expect(await code(repositories.servers.remove(LOCAL_SERVER_ID))).toBe("FORBIDDEN");
    const server = await remoteServer();
    const { environmentId } = await seedResource(database.db);
    await database.db.update(environments).set({ serverId: server.id }).where(eq(environments.id, environmentId));
    expect(await code(repositories.servers.remove(server.id))).toBe("SERVER_IN_USE");
    await database.db.update(environments).set({ serverId: LOCAL_SERVER_ID }).where(eq(environments.id, environmentId));
    expect(await repositories.servers.remove(server.id)).toBe(true);
    expect(await repositories.servers.get(server.id)).toBeNull();
    expect(await repositories.servers.remove(server.id)).toBe(false);
  });

  test("a project whose environments remain is still refused (RESTRICT foreign key)", async () => {
    const { projectId } = await seedResource(database.db);
    expect(await code(repositories.projects.remove(projectId))).toBe("CONFIG_CONFLICT");
  });
});

describe("environments.assignServer (I20, I21, M2-F)", () => {
  test("I20: an active or queued deployment keeps the environment on its server", async () => {
    const server = await remoteServer();
    const { environmentId, resourceId } = await seedResource(database.db);
    const store = createDeploymentStore(database.db);
    const record = await store.enqueue({
      resourceId,
      trigger: "cli",
      triggeredBy: "admin",
      sourceRef: { kind: "image", image: "traefik/whoami" },
    });
    expect(await code(repositories.environments.assignServer(environmentId, server.id))).toBe(
      "ENVIRONMENT_HAS_DEPLOYMENTS"
    );
    await database.db.update(deployments).set({ status: "failed" }).where(eq(deployments.id, record.id));
    expect((await repositories.environments.assignServer(environmentId, server.id))?.serverId).toBe(server.id);
    expect(await repositories.environments.assignServer(Bun.randomUUIDv7(), server.id)).toBeNull();
    expect(await code(repositories.environments.assignServer(environmentId, Bun.randomUUIDv7()))).toBe(
      "SERVER_NOT_FOUND"
    );
  });

  test("I21 applies to the scope the project inherits from the instance too", async () => {
    const server = await remoteServer();
    const { projectId } = await seedResource(database.db);
    const instance = await repositories.instance.get();
    await repositories.instance.update({
      defaults: { ...(instance?.defaults ?? ({} as never)), network: { scope: "project" } },
    });
    expect(
      await code(repositories.environments.create(projectId, { slug: "qa", name: "QA", serverId: server.id }))
    ).toBe("NETWORK_SCOPE_SPANS_SERVERS");
    // The project's own scope wins over the instance one.
    await repositories.projects.update(projectId, { defaults: { network: { scope: "environment" } } });
    const qa = await repositories.environments.create(projectId, { slug: "qa", name: "QA", serverId: server.id });
    expect(qa.serverId).toBe(server.id);
    expect(await code(repositories.projects.update(projectId, { defaults: {} }))).toBe("NETWORK_SCOPE_SPANS_SERVERS");
  });

  test("moving renames the platform domains to the new server's base domain, redirects included", async () => {
    const server = await remoteServer("node.example.test");
    const { environmentId, resourceId } = await seedResource(database.db);
    const [project] = await database.db.select().from(projects).limit(1);
    const host = (baseDomain: string) =>
      platformHostname({ resource: "web", environment: "production", project: project?.slug ?? "", baseDomain });
    await repositories.domains.attach(resourceId, { host: host("ntacorn.localhost"), origin: "platform" });
    await repositories.domains.attach(resourceId, {
      host: "www.shop.example.com",
      origin: "custom",
      redirectTo: host("ntacorn.localhost"),
    });
    await repositories.domains.updateCertificate(host("ntacorn.localhost"), { status: "valid", issuer: "Local CA" });

    await repositories.environments.assignServer(environmentId, server.id);
    const domains = await repositories.domains.listByResource(resourceId);
    const platform = domains.find(domain => domain.origin === "platform");
    expect(platform?.host).toBe(host("node.example.test"));
    expect(platform?.certificate).toEqual({ status: "pending" });
    expect(domains.find(domain => domain.origin === "custom")?.redirectTo).toBe(host("node.example.test"));
  });
});

describe("domains (NTA-84)", () => {
  test("updateCertificate stores the probe by host and clears what the new state lacks", async () => {
    const { resourceId } = await seedResource(database.db);
    await repositories.domains.attach(resourceId, { host: "Shop.Example.com", origin: "custom" });
    const notAfter = new Date("2027-01-01T00:00:00.000Z");
    const valid = await repositories.domains.updateCertificate("shop.example.com", {
      status: "valid",
      issuer: "Caddy Local Authority",
      notAfter,
    });
    expect(valid?.certificate).toEqual({ status: "valid", issuer: "Caddy Local Authority", notAfter });
    const failed = await repositories.domains.updateCertificate("shop.example.com", {
      status: "error",
      error: "refused",
    });
    expect(failed?.certificate).toEqual({ status: "error", error: "refused" });
    expect(await repositories.domains.updateCertificate("unknown.example.com", { status: "valid" })).toBeNull();
  });

  test("probe targets are the domains of active resources on the server, without tls off", async () => {
    const server = await remoteServer();
    const active = await seedResource(database.db, whoami);
    const idle = await seedResource(database.db, whoami);
    for (const ids of [active, idle])
      await database.db.update(environments).set({ serverId: server.id }).where(eq(environments.id, ids.environmentId));
    await repositories.domains.attach(active.resourceId, { host: "a.example.com", origin: "custom" });
    await repositories.domains.attach(active.resourceId, { host: "b.example.com", origin: "custom", tls: "off" });
    await repositories.domains.attach(idle.resourceId, { host: "c.example.com", origin: "custom" });
    const store = createDeploymentStore(database.db);
    const record = await store.enqueue({
      resourceId: active.resourceId,
      trigger: "cli",
      triggeredBy: "admin",
      sourceRef: { kind: "image", image: "traefik/whoami" },
    });
    // Only the status matters here: the snapshot the check constraint requires is a placeholder.
    await database.db
      .update(deployments)
      .set({ status: "active", spec: {} as never, specHash: "placeholder" })
      .where(eq(deployments.id, record.id));

    const targets = await repositories.domains.listProbeTargets(server.id);
    expect(targets.map(target => target.domain.host)).toEqual(["a.example.com"]);
    expect(targets[0]).toMatchObject({ projectId: active.projectId, environmentId: active.environmentId });
    expect(await repositories.domains.listProbeTargets(LOCAL_SERVER_ID)).toEqual([]);
    expect(await repositories.domains.listProbeTargets(server.id, { resourceId: idle.resourceId })).toEqual([]);
    const hosts = await database.db.select().from(domainAttachments);
    expect(hosts).toHaveLength(3);
  });
});
