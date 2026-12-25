import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createDeploymentStore } from "@/repositories/deployments";
import { createDeploymentHistoryRepository } from "@/repositories/history";
import { environments, resources, servers } from "@/schema";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import {
  LOCAL_SERVER_ID,
  runtimeProjectName,
  type DeploymentSpec,
  type DeploymentStore,
} from "@neotamia/ntacorn-contracts";
import { seedResource } from "./fixtures";

// Desired runtime state read at start (NTA-82): which deployments the node should keep running.

const INSTANCE = "0194f5a0-0000-7000-8000-00000000000a";
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let store: DeploymentStore;
let history: ReturnType<typeof createDeploymentHistoryRepository>;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createDeploymentStore(database.db);
  history = createDeploymentHistoryRepository(database.db);
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

type Ids = Awaited<ReturnType<typeof seedResource>>;

function spec(ids: Ids, deploymentId: string, options: { exposed: boolean; instanceId?: string }): DeploymentSpec {
  const network = `acorn-e-${ids.environmentId.replaceAll("-", "")}`;
  const host = "web-production-shop.ntacorn.localhost";
  return {
    schemaVersion: 1,
    instanceId: options.instanceId ?? INSTANCE,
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
        networks: [{ key: "app", aliases: ["web.production"] }],
        volumes: [],
        secrets: [],
        restart: "unless-stopped",
        labels: {},
        ...(options.exposed
          ? {
              edge: {
                domains: [{ host, origin: "platform" as const }],
                servicePort: 80,
                tlsDefault: "auto_http01" as const,
              },
            }
          : {}),
      },
    ],
    networks: [{ key: "app", name: network, scope: "environment", labels: {} }],
    volumes: [],
    secrets: [],
  };
}

/** A deployment taken to `until`, with its snapshot. */
async function deployment(
  ids: Ids,
  until: "starting" | "active" | "stopped" | "superseded",
  options: { exposed?: boolean; instanceId?: string } = {}
) {
  const record = await store.enqueue({
    resourceId: ids.resourceId,
    trigger: "cli",
    triggeredBy: "admin",
    sourceRef: { kind: "image", image: "traefik/whoami" },
  });
  await store.claim(record.id, "worker", 60_000);
  const snapshot = spec(ids, record.id, { exposed: options.exposed ?? false, instanceId: options.instanceId });
  await store.writeSnapshot(record.id, { spec: snapshot, specHash: record.id });
  await store.transition(record.id, "preparing", "starting");
  if (until !== "starting") {
    await store.transition(record.id, "starting", "verifying");
    await store.activate(record.id);
    if (until === "stopped") await store.transition(record.id, "active", "stopped");
    if (until === "superseded") await store.supersedeActive(ids.resourceId, Bun.randomUUIDv7());
  }
  return { id: record.id, spec: snapshot };
}

describe("desiredRuntimeState (NTA-82)", () => {
  test("keeps active, applying and the last stopped deployments, with the edge on exposed networks", async () => {
    const exposed = await seedResource(database.db);
    const applying = await seedResource(database.db);
    const stopped = await seedResource(database.db);
    const gone = await seedResource(database.db);
    const web = await deployment(exposed, "active", { exposed: true });
    const next = await deployment(applying, "starting");
    await deployment(stopped, "stopped");
    const last = await deployment(stopped, "stopped");
    await database.db.update(resources).set({ status: "stopped" }).where(eq(resources.id, stopped.resourceId));
    await deployment(gone, "superseded");

    const read = await history.desiredRuntimeState(INSTANCE);
    expect(read.skipped).toEqual([]);
    expect(read.state).not.toHaveProperty("partial");
    expect(read.state.deployments.map(entry => entry.deploymentId).toSorted()).toEqual(
      [web.id, next.id, last.id].toSorted()
    );
    expect(read.state.networks).toContainEqual({ name: web.spec.networks[0]?.name ?? "", edge: true });
    expect(read.state.networks).toContainEqual({ name: next.spec.networks[0]?.name ?? "", edge: false });
    expect(read.state.networks.map(entry => entry.name)).not.toContain(
      spec(gone, Bun.randomUUIDv7(), { exposed: false }).networks[0]?.name
    );
  });

  test("skips a snapshot of another instance and marks the state partial", async () => {
    const mine = await seedResource(database.db);
    const theirs = await seedResource(database.db);
    await deployment(mine, "active");
    const foreign = await deployment(theirs, "active", { instanceId: "0194f5a0-0000-7000-8000-00000000000b" });
    const read = await history.desiredRuntimeState(INSTANCE);
    expect(read.skipped).toEqual([{ deploymentId: foreign.id, reason: "other_instance" }]);
    expect(read.state.partial).toBe(true);
    expect(read.state.deployments).toHaveLength(1);
  });
});

describe("desiredRuntimeState per server (M2)", () => {
  test("keeps only the deployments of the environments on the server, and names it", async () => {
    const local = await seedResource(database.db);
    const remote = await seedResource(database.db);
    const serverId = Bun.randomUUIDv7();
    await database.db.insert(servers).values({ id: serverId, slug: "node-2", name: "Node 2", kind: "remote" });
    await database.db.update(environments).set({ serverId }).where(eq(environments.id, remote.environmentId));
    const onLocal = await deployment(local, "active");
    const onRemote = await deployment(remote, "active");

    const read = await history.desiredRuntimeState(INSTANCE, { serverId });
    expect(read.state.serverId).toBe(serverId);
    expect(read.state.deployments.map(entry => entry.deploymentId)).toEqual([onRemote.id]);
    const own = await history.desiredRuntimeState(INSTANCE, { serverId: LOCAL_SERVER_ID });
    expect(own.state.deployments.map(entry => entry.deploymentId)).toEqual([onLocal.id]);
    // Without a server, every deployment of the instance, as before M2.
    const all = await history.desiredRuntimeState(INSTANCE);
    expect(all.state.deployments).toHaveLength(2);
    expect(all.state).not.toHaveProperty("serverId");
  });
});
