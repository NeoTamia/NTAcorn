import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AcornError,
  IN_FLIGHT_STATUSES,
  POSTGRES_IMAGES,
  type Artifact,
  type DeploymentStatus,
} from "@neotamia/ntacorn-contracts";
import { deployments } from "@neotamia/ntacorn-database";
import { createFakeBuilder, untilAborted, type FakeBuilder } from "@neotamia/ntacorn-test-utils";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createRedisDeploymentQueue } from "@/worker/redis-queue";
import { GIT_APP, TOKEN, createHarness, redisUrl, seed, until, type Harness } from "./harness";

const BUILT: Artifact = { imageRef: "registry.invalid/shop:built", imageDigest: `sha256:${"a".repeat(64)}` };

/** A builder held until the test releases it, one build at a time. */
function gate() {
  const waiting: (() => void)[] = [];
  return {
    waiting,
    build: async (): Promise<Artifact> => {
      await new Promise<void>(resolve => waiting.push(resolve));
      return BUILT;
    },
    release() {
      waiting.shift()?.();
    },
  };
}

let h: Harness;
let builder: FakeBuilder;
beforeAll(async () => {
  builder = createFakeBuilder("dockerfile", BUILT);
  h = await createHarness({ builder, concurrency: 3 });
  await h.worker.start();
});
beforeEach(() => {
  builder.behaviour = BUILT;
});
afterAll(async () => {
  await h.close();
});

const deploy = (resourceId: string, body: object = { trigger: "cli" }) =>
  h.api("POST", `/resources/${resourceId}/deployments`, body);
const statusOf = async (deploymentId: string) =>
  (await h.api("GET", `/deployments/${deploymentId}`)).body.status as DeploymentStatus;
const settled = (deploymentId: string, status: DeploymentStatus) =>
  until(async () => (await statusOf(deploymentId)) === status);

describe("deployments through the queue and the worker", () => {
  test("a deployment is queued with 202, then runs to active", async () => {
    const { resource } = await seed(h);
    const queued = await deploy(resource.id);
    expect(queued).toMatchObject({
      status: 202,
      body: { status: "queued", revision: 1, trigger: "cli", triggeredBy: "admin" },
    });
    await settled(queued.body.id, "active");
    // The pipeline activates the deployment, records its `active` event, then marks the resource
    // running: a read in between sees the deployment active and the resource still deploying.
    await until(async () => (await h.api("GET", `/resources/${resource.id}`)).body.status === "running");
    const detail = (await h.api("GET", `/deployments/${queued.body.id}`)).body;
    expect(detail).toMatchObject({ specHash: expect.any(String), effectiveConfig: { schemaVersion: 1 } });
    expect(detail.spec.services[0].image.ref).toBe("traefik/whoami");
    expect(detail).not.toHaveProperty("leaseOwner");
    const events = (await h.api("GET", `/deployments/${queued.body.id}/events`)).body.items;
    const statuses = events
      .filter((event: { type: string }) => event.type === "status_changed")
      .map((event: { toStatus: string }) => event.toStatus);
    expect(statuses).toEqual(["queued", "preparing", "starting", "verifying", "active"]);
    const list = await h.api("GET", `/resources/${resource.id}/deployments`);
    expect(list.body.items.map((entry: { id: string }) => entry.id)).toEqual([queued.body.id]);
  });

  test("one deployment in flight per resource under concurrency, in revision order (I4)", async () => {
    const held = gate();
    builder.behaviour = held.build;
    const { resource } = await seed(h, GIT_APP);
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) ids.push((await deploy(resource.id)).body.id);
    const inFlight = async () =>
      (
        await h.database.db
          .select({ id: deployments.id })
          .from(deployments)
          .where(and(eq(deployments.resourceId, resource.id), inArray(deployments.status, [...IN_FLIGHT_STATUSES])))
      ).length;
    for (const id of ids) {
      await until(() => held.waiting.length === 1);
      expect(await inFlight()).toBe(1);
      expect(await statusOf(id)).toBe("building");
      held.release();
      await settled(id, "active");
    }
    expect(await Promise.all(ids.map(statusOf))).toEqual(["superseded", "superseded", "active"]);
  });

  test("a deployment interrupted while building fails with INTERRUPTED, and the next one runs", async () => {
    const { resource } = await seed(h, GIT_APP);
    // A worker crashed while building: claimed, building, lease expired.
    const crashed = await h.store.enqueue({
      resourceId: resource.id,
      trigger: "cli",
      triggeredBy: "admin",
      sourceRef: { kind: "git", url: GIT_APP.source.repository.url },
    });
    await h.store.claim(crashed.id, "crashed-worker", 60_000);
    await h.store.transition(crashed.id, "preparing", "building");
    await h.database.db
      .update(deployments)
      .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
      .where(eq(deployments.id, crashed.id));
    await h.worker.sweep();
    expect((await h.api("GET", `/deployments/${crashed.id}`)).body).toMatchObject({
      status: "failed",
      error: { code: "INTERRUPTED" },
    });
    const next = await deploy(resource.id);
    await settled(next.body.id, "active");
  });

  test("the snapshot is frozen: a variable changed during the build waits for the next revision (I6)", async () => {
    const held = gate();
    builder.behaviour = held.build;
    const { environment, resource } = await seed(h, GIT_APP);
    await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [{ key: "LOG_LEVEL", value: "info" }],
    });
    const first = await deploy(resource.id);
    await until(() => held.waiting.length === 1);
    await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [{ key: "LOG_LEVEL", value: "debug" }],
    });
    held.release();
    await settled(first.body.id, "active");
    const frozen = (await h.api("GET", `/deployments/${first.body.id}`)).body;
    expect(frozen.effectiveConfig.variables).toEqual([{ name: "LOG_LEVEL", value: "info" }]);

    const view = await h.api("GET", `/resources/${resource.id}/effective-config`);
    expect(view.body).toMatchObject({ pendingChanges: true, activeSpecHash: frozen.specHash });
    expect(view.body.config.variables).toEqual([{ name: "LOG_LEVEL", value: "debug" }]);

    await expect(h.store.writeEffectiveConfig(first.body.id, frozen.effectiveConfig)).rejects.toThrow(AcornError);
    await expect(
      h.database.db.update(deployments).set({ specHash: "tampered" }).where(eq(deployments.id, first.body.id))
    ).rejects.toThrow();
  });

  test("the effective configuration has no pending change right after a deployment (NTA-44)", async () => {
    const { resource } = await seed(h);
    expect((await h.api("GET", `/resources/${resource.id}/effective-config`)).body.pendingChanges).toBe(true);
    const done = await deploy(resource.id);
    await settled(done.body.id, "active");
    const view = (await h.api("GET", `/resources/${resource.id}/effective-config`)).body;
    expect(view).toMatchObject({ pendingChanges: false, currentSpecHash: view.activeSpecHash });
  });

  test("a recreate deployment keeps the previous specHash as the reference until it is active (NTA-85)", async () => {
    const { resource } = await seed(h);
    const first = await deploy(resource.id);
    await settled(first.body.id, "active");
    const before = (await h.api("GET", `/resources/${resource.id}/effective-config`)).body;
    expect(before.pendingChanges).toBe(false);

    // The runtime holds the second deployment once the previous one was superseded (recreate).
    const healthy = h.agent.behaviour;
    let release: (() => void) | undefined;
    h.agent.behaviour = async () => {
      await new Promise<void>(resolve => (release = resolve));
      return { networksCreated: [], edgeAttached: [], containers: [], healthy: true, services: [] };
    };
    try {
      const second = await deploy(resource.id);
      await until(() => release !== undefined);
      // The pipeline moves to verifying from the agent's verify event, asynchronously.
      await settled(second.body.id, "verifying");
      expect(await statusOf(first.body.id)).toBe("superseded");
      const during = (await h.api("GET", `/resources/${resource.id}/effective-config`)).body;
      expect(during).toMatchObject({ pendingChanges: false, activeSpecHash: before.activeSpecHash });

      release?.();
      await settled(second.body.id, "active");
      const after = (await h.api("GET", `/resources/${resource.id}/effective-config`)).body;
      const active = (await h.api("GET", `/deployments/${second.body.id}`)).body;
      expect(after).toMatchObject({ pendingChanges: false, activeSpecHash: active.specHash });
    } finally {
      release?.();
      h.agent.behaviour = healthy;
    }
  });
});

describe("cancellation", () => {
  test("a queued deployment is cancelled in the database", async () => {
    const held = gate();
    builder.behaviour = held.build;
    const { resource } = await seed(h, GIT_APP);
    const running = await deploy(resource.id);
    await until(() => held.waiting.length === 1);
    const waiting = await deploy(resource.id);
    const cancelled = await h.api("POST", `/deployments/${waiting.body.id}/cancel`);
    expect(cancelled).toMatchObject({ status: 202, body: { status: "cancelled", error: { code: "CANCELLED" } } });
    held.release();
    await settled(running.body.id, "active");
    const active = await h.api("POST", `/deployments/${running.body.id}/cancel`);
    expect(active).toMatchObject({ status: 409, body: { code: "DEPLOYMENT_NOT_CANCELLABLE" } });
  });

  test("a building deployment is aborted by its worker through Redis", async () => {
    builder.behaviour = signal => untilAborted(signal);
    const { resource } = await seed(h, GIT_APP);
    const started = await deploy(resource.id);
    await settled(started.body.id, "building");
    expect((await h.api("POST", `/deployments/${started.body.id}/cancel`)).status).toBe(202);
    await settled(started.body.id, "cancelled");
    expect((await h.api("GET", `/resources/${resource.id}`)).body.status).toBe("idle");
  });
});

describe("rollback, restart and stop", () => {
  test("a rollback reuses the artifact and configuration of the deployment it rolls back to", async () => {
    const { environment, resource } = await seed(h, GIT_APP);
    await h.api("PUT", `/environments/${environment.id}/variables`, { variables: [{ key: "V", value: "1" }] });
    const first = await deploy(resource.id);
    await settled(first.body.id, "active");
    builder.behaviour = { ...BUILT, imageRef: "registry.invalid/shop:second" };
    await h.api("PUT", `/environments/${environment.id}/variables`, { variables: [{ key: "V", value: "2" }] });
    const second = await deploy(resource.id);
    await settled(second.body.id, "active");
    const builds = builder.requests.length;

    const rollback = await h.api("POST", `/deployments/${first.body.id}/rollback`);
    expect(rollback).toMatchObject({
      status: 202,
      body: { trigger: "rollback", rollbackOf: first.body.id, revision: 3, artifact: BUILT },
    });
    await settled(rollback.body.id, "active");
    expect(builder.requests).toHaveLength(builds);
    const detail = (await h.api("GET", `/deployments/${rollback.body.id}`)).body;
    expect(detail.effectiveConfig.variables).toEqual([{ name: "V", value: "1" }]);
    expect(await statusOf(second.body.id)).toBe("superseded");
  });

  test("only a deployment that became active can be rolled back to", async () => {
    builder.behaviour = new AcornError("BUILD_FAILED", "Build failed");
    const { resource } = await seed(h, GIT_APP);
    const failed = await deploy(resource.id);
    await settled(failed.body.id, "failed");
    expect((await h.api("GET", `/deployments/${failed.body.id}`)).body.error.code).toBe("BUILD_FAILED");
    const refused = await h.api("POST", `/deployments/${failed.body.id}/rollback`);
    expect(refused).toMatchObject({ status: 409, body: { code: "DEPLOYMENT_STATE_CONFLICT" } });
  });

  test("stop moves the active deployment and the resource to stopped; restart needs an active one", async () => {
    const { resource } = await seed(h);
    expect((await h.api("POST", `/resources/${resource.id}/restart`)).body.code).toBe("DEPLOYMENT_STATE_CONFLICT");
    const done = await deploy(resource.id);
    await settled(done.body.id, "active");
    expect((await h.api("POST", `/resources/${resource.id}/restart`)).status).toBe(202);
    expect((await h.api("POST", `/resources/${resource.id}/stop`)).status).toBe(202);
    expect(await statusOf(done.body.id)).toBe("stopped");
    expect((await h.api("GET", `/resources/${resource.id}`)).body.status).toBe("stopped");
  });

  test("a resource with a running deployment cannot be deleted", async () => {
    const held = gate();
    builder.behaviour = held.build;
    const { resource } = await seed(h, GIT_APP);
    const running = await deploy(resource.id);
    await until(() => held.waiting.length === 1);
    const refused = await h.api("DELETE", `/resources/${resource.id}`);
    expect(refused).toMatchObject({ status: 409, body: { code: "DEPLOYMENT_STATE_CONFLICT" } });
    held.release();
    await settled(running.body.id, "active");
    expect((await h.api("DELETE", `/resources/${resource.id}`)).status).toBe(202);
    await h.controlPlane.idle();
    expect((await h.api("GET", `/resources/${resource.id}`)).status).toBe(404);
  });

  test("postgres databases deploy from their pinned image since M5-J; other engines are refused", async () => {
    const { environment } = await seed(h);
    const db = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "db",
      name: "DB",
      spec: { type: "database", engine: "postgres", version: "18" },
    });
    expect(db.status).toBe(201);
    const queued = await deploy(db.body.id);
    expect(queued.status).toBe(202);
    expect(queued.body.sourceRef).toEqual({ kind: "image", image: POSTGRES_IMAGES["18"] });
    const mysql = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "legacy",
      name: "Legacy",
      spec: { type: "database", engine: "mysql", version: "8" },
    });
    expect((await deploy(mysql.body.id)).body.code).toBe("UNSUPPORTED_RESOURCE_TYPE");
  });
});

describe("logs", () => {
  test("streams the build log as one LogLine JSON per SSE data event", async () => {
    const { resource } = await seed(h);
    const done = await deploy(resource.id);
    await settled(done.body.id, "active");
    const directory = join(h.stateDir, "deployments", done.body.id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "build.log"), "step 1/2\nstep 2/2\n");
    const response = await h.app.handle(
      new Request(`http://localhost/api/v1/deployments/${done.body.id}/logs?stream=build&follow=true`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    );
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const events = (await response.text())
      .split("\n\n")
      .filter(Boolean)
      .map(event => JSON.parse(event.replace(/^data: /, "")));
    expect(events).toEqual([
      { at: expect.any(String), stream: "build", line: "step 1/2" },
      { at: expect.any(String), stream: "build", line: "step 2/2" },
    ]);
  });
});

describe("Redis deployment queue", () => {
  test("FIFO, delayed requeue without duplicates, and abort", async () => {
    const queue = createRedisDeploymentQueue(redisUrl(), { prefix: `acorn-test-${crypto.randomUUID()}`, pollMs: 50 });
    const entry = (n: number) => ({
      deploymentId: Bun.randomUUIDv7(),
      resourceId: `0194d2f0-0000-7000-8000-00000000000${n}`,
    });
    const [a, b, c] = [entry(1), entry(2), entry(3)];
    const signal = new AbortController().signal;
    await queue.enqueue(a);
    await queue.enqueue(b);
    expect(await queue.next({ signal })).toEqual(a);
    expect(await queue.next({ signal })).toEqual(b);
    await queue.requeue(c, 100);
    await queue.requeue(c, 100);
    expect(await queue.next({ signal, timeoutMs: 20 })).toBeNull();
    expect(await queue.next({ signal, timeoutMs: 1_000 })).toEqual(c);
    expect(await queue.next({ signal, timeoutMs: 200 })).toBeNull();
    const abort = new AbortController();
    const pending = queue.next({ signal: abort.signal });
    abort.abort();
    expect(await pending).toBeNull();
    queue.close();
  });
});
