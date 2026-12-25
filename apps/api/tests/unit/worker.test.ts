import { afterEach, describe, expect, test } from "bun:test";
import type { Builder, DeploymentStatus, ResourceSpec } from "@neotamia/ntacorn-contracts";
import { createDeploymentPipeline, createRegistry } from "@neotamia/ntacorn-core";
import {
  createFakeAgent,
  createFakeBuilder,
  createFakeConfigEngine,
  createFakeContextPort,
  createFakeFetcher,
  createFakeWorkspace,
  createMemoryDeploymentStore,
  createMemoryQueue,
  makeContext,
  untilAborted,
} from "@neotamia/ntacorn-test-utils";
import { createLocalCancellationChannel } from "@/worker/cancellation";
import { createDeploymentWorker, type DeploymentWorker } from "@/worker/worker";

const GIT: ResourceSpec = {
  type: "application",
  source: { kind: "git", repository: { url: "https://example.invalid/shop.git" }, build: { type: "dockerfile" } },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
};

const quiet = () => undefined;
let started: DeploymentWorker | undefined;
afterEach(async () => {
  await started?.stop({ timeoutMs: 1_000 });
  started = undefined;
});

function setup(options: { spec?: ResourceSpec; builder?: Builder; concurrency?: number } = {}) {
  const store = createMemoryDeploymentStore();
  const queue = createMemoryQueue();
  const cancellations = createLocalCancellationChannel();
  const context = makeContext({ spec: options.spec });
  const contexts = createFakeContextPort(context);
  const builders = createRegistry<Builder>("builders");
  builders.register("dockerfile", options.builder ?? createFakeBuilder("dockerfile"));
  builders.register("image", createFakeBuilder("image"));
  const pipeline = createDeploymentPipeline({
    store,
    context: contexts,
    agent: createFakeAgent(),
    builders,
    fetcher: createFakeFetcher(),
    workspace: createFakeWorkspace(),
    config: createFakeConfigEngine(),
  });
  const worker = createDeploymentWorker({
    pipeline,
    store,
    queue,
    cancellations,
    concurrency: options.concurrency ?? 2,
    requeueDelayMs: 10,
    log: quiet,
  });
  started = worker;
  const enqueue = async (push = true) => {
    const record = await store.enqueue({
      resourceId: context.resource.id,
      trigger: "cli",
      triggeredBy: "admin",
      sourceRef: { kind: "image", image: "traefik/whoami" },
    });
    if (push) await queue.enqueue({ deploymentId: record.id, resourceId: record.resourceId });
    return record;
  };
  return { store, queue, cancellations, context, contexts, worker, enqueue };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition not met in time");
    await Bun.sleep(5);
  }
}

const statusOf = async (store: ReturnType<typeof createMemoryDeploymentStore>, id: string) =>
  (await store.get(id))?.status as DeploymentStatus;

describe("deployment worker", () => {
  test("runs a queued deployment to active and sets the resource running", async () => {
    const { store, contexts, context, worker, enqueue } = setup();
    await worker.start();
    const record = await enqueue();
    await until(async () => (await statusOf(store, record.id)) === "active");
    expect(contexts.statuses.get(context.resource.id)).toEqual(["deploying", "running"]);
  });

  test("recovers at start the queued deployments the queue lost, and the expired leases", async () => {
    const { store, worker, enqueue } = setup();
    const interrupted = await enqueue(false);
    const lost = await enqueue(false);
    // A worker that died while building: claimed, then its lease expired.
    await store.claim(interrupted.id, "dead-worker", 60_000);
    store.expireLease(interrupted.id);
    await worker.start();
    expect(await store.get(interrupted.id)).toMatchObject({ status: "failed", error: { code: "INTERRUPTED" } });
    await until(async () => (await statusOf(store, lost.id)) === "active");
  });

  test("keeps one deployment in flight per resource and runs them in revision order", async () => {
    let releases: (() => void)[] = [];
    const builder = createFakeBuilder("dockerfile", async () => {
      await new Promise<void>(resolve => releases.push(resolve));
      return { imageRef: "registry.invalid/shop:1" };
    });
    const { store, worker, enqueue } = setup({ spec: GIT, builder, concurrency: 3 });
    await worker.start();
    const first = await enqueue();
    const second = await enqueue();
    const third = await enqueue();
    for (let step = 0; step < 3; step += 1) {
      await until(() => releases.length === 1);
      const inFlight = [...store.records.values()].filter(entry =>
        ["preparing", "building", "starting", "verifying"].includes(entry.status)
      );
      expect(inFlight).toHaveLength(1);
      const release = releases[0];
      releases = [];
      release?.();
    }
    await until(async () => (await statusOf(store, third.id)) === "active");
    expect(await statusOf(store, first.id)).toBe("superseded");
    expect(await statusOf(store, second.id)).toBe("superseded");
  });

  test("cancels a running deployment through the cancellation channel", async () => {
    const builder = createFakeBuilder("dockerfile", signal => untilAborted(signal));
    const { store, cancellations, worker, enqueue } = setup({ spec: GIT, builder });
    await worker.start();
    const record = await enqueue();
    await until(async () => (await statusOf(store, record.id)) === "building");
    await cancellations.request(record.id);
    await until(async () => (await statusOf(store, record.id)) === "cancelled");
    expect((await store.get(record.id))?.error?.code).toBe("CANCELLED");
    expect(worker.running()).toEqual([]);
  });

  test("drops entries of deployments that are no longer queued", async () => {
    const { store, queue, worker, enqueue } = setup();
    const record = await enqueue(false);
    await store.transition(record.id, "queued", "cancelled");
    await queue.enqueue({ deploymentId: record.id, resourceId: record.resourceId });
    await worker.start();
    await until(() => queue.entries.length === 0);
    await Bun.sleep(30);
    expect(await statusOf(store, record.id)).toBe("cancelled");
    expect(queue.entries).toHaveLength(0);
  });
});
