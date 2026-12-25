import { afterEach, describe, expect, test } from "bun:test";
import {
  AcornError,
  type OperationEvent,
  type ReconcileReport,
  type StartOperationBody,
} from "@neotamia/ntacorn-contracts";
import {
  emptyReconcileReport,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
  untilAborted,
} from "@neotamia/ntacorn-test-utils";
import { createOperationManager, type OperationManager, type OperationRunner } from "@/operations";

// The operation journal: seq, resume with after, idempotency, cancellation, one deploy per resource
// and retention, with a scripted runner instead of Docker.

let manager: OperationManager | undefined;
afterEach(() => manager?.close());

const never = new AbortController().signal;

function deployBody(key: string, resourceId?: string): StartOperationBody {
  const ids = { ...testIds(), ...(resourceId ? { resourceId } : {}) };
  const context = makeContext({ ids });
  const spec = makeDeploymentSpec({
    config: makeEffectiveConfig(context),
    instanceId: ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: 1,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "web" },
    artifact: { imageRef: "traefik/whoami" },
  });
  return { kind: "deploy", idempotencyKey: key, deploy: { spec } };
}

const reconcileBody = (key: string): StartOperationBody => ({
  kind: "reconcile",
  idempotencyKey: key,
  reconcile: { desired: { instanceId: Bun.randomUUIDv7(), deployments: [], networks: [] } },
});

async function collect(source: AsyncIterable<OperationEvent>): Promise<OperationEvent[]> {
  const entries: OperationEvent[] = [];
  for await (const entry of source) entries.push(entry);
  return entries;
}

/** A runner the test releases by hand, emitting `steps` events first. */
function gatedRunner(steps = 2) {
  const waiting: (() => void)[] = [];
  const calls: StartOperationBody[] = [];
  const run: OperationRunner = async (body, ctx) => {
    calls.push(body);
    for (let index = 1; index <= steps; index++) ctx.emit({ type: "step", message: `step ${index}` });
    await Promise.race([new Promise<void>(resolve => waiting.push(resolve)), untilAborted(ctx.signal)]);
    return emptyReconcileReport();
  };
  return { run, calls, release: () => waiting.splice(0).forEach(resolve => resolve()) };
}

describe("operation manager", () => {
  test("journals events then the result with growing seq, and replays them", async () => {
    manager = createOperationManager({
      run: async (_body, ctx) => {
        ctx.emit({ type: "step", message: "Ensuring networks", data: { step: "networks" } });
        ctx.emit({ type: "log", message: "pulled" });
        return emptyReconcileReport();
      },
    });
    const { operationId } = await manager.start(reconcileBody("k1"));
    const entries = await collect(manager.events(operationId, undefined, never));
    expect(entries.map(entry => [entry.seq, entry.type])).toEqual([
      [1, "event"],
      [2, "event"],
      [3, "result"],
    ]);
    const first = entries[0];
    expect(first?.type === "event" && first.event.at).toBeTruthy();
    // The journal stays readable after the end.
    expect(await collect(manager.events(operationId, undefined, never))).toEqual(entries);
  });

  test("resumes after a seq and streams live entries until the end", async () => {
    const runner = gatedRunner(3);
    manager = createOperationManager({ run: runner.run });
    const { operationId } = await manager.start(reconcileBody("k2"));
    await Bun.sleep(1);

    const resumed = collect(manager.events(operationId, 2, never));
    runner.release();
    const entries = await resumed;
    expect(entries.map(entry => entry.seq)).toEqual([3, 4]);
    expect(entries.at(-1)?.type).toBe("result");
    expect(await collect(manager.events(operationId, 4, never))).toEqual([]);
  });

  test("returns the same operation for the same idempotency key", async () => {
    const runner = gatedRunner();
    manager = createOperationManager({ run: runner.run });
    const first = await manager.start(reconcileBody("deployment-1:reconcile"));
    const again = await manager.start(reconcileBody("deployment-1:reconcile"));
    expect(again).toEqual(first);
    expect(runner.calls).toHaveLength(1);
    runner.release();
    await collect(manager.events(first.operationId, undefined, never));
    // Still the same once finished, within the retention.
    expect(await manager.start(reconcileBody("deployment-1:reconcile"))).toEqual(first);
    expect(runner.calls).toHaveLength(1);

    const other = await manager.start(reconcileBody("deployment-2:reconcile"));
    expect(other.operationId).not.toBe(first.operationId);
    await expect(manager.start(deployBody("deployment-2:reconcile"))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  test("cancels a running operation through its signal", async () => {
    let signal: AbortSignal | undefined;
    manager = createOperationManager({
      run: async (_body, ctx) => {
        signal = ctx.signal;
        ctx.emit({ type: "step", message: "started" });
        return untilAborted(ctx.signal);
      },
    });
    const { operationId } = await manager.start(reconcileBody("k3"));
    const stream = collect(manager.events(operationId, undefined, never));
    await manager.cancel(operationId);
    const entries = await stream;
    expect(signal?.aborted).toBe(true);
    expect(entries.at(-1)).toEqual({
      seq: 2,
      type: "error",
      error: { code: "CANCELLED", message: "The operation was cancelled" },
    });
    // Cancelling a finished operation changes nothing.
    await manager.cancel(operationId);
    expect(await collect(manager.events(operationId, undefined, never))).toHaveLength(2);
  });

  test("runs at most one deploy at a time per resource", async () => {
    const runner = gatedRunner(0);
    manager = createOperationManager({ run: runner.run });
    const resourceId = Bun.randomUUIDv7();
    const first = await manager.start(deployBody("d1:deploy", resourceId));
    await expect(manager.start(deployBody("d2:deploy", resourceId))).rejects.toMatchObject({
      code: "DEPLOYMENT_STATE_CONFLICT",
    });
    // Another resource, or another kind on the same one, is not blocked.
    await manager.start(deployBody("d3:deploy"));
    await manager.start(reconcileBody("r1"));

    runner.release();
    await collect(manager.events(first.operationId, undefined, never));
    const next = await manager.start(deployBody("d2:deploy", resourceId));
    expect(next.operationId).not.toBe(first.operationId);
  });

  test("journals AcornError codes and hides other errors", async () => {
    let failure: unknown = new AcornError("IMAGE_PULL_FAILED", "Could not pull traefik/whoami");
    manager = createOperationManager({
      run: async () => {
        throw failure;
      },
    });
    const pulled = await manager.start(reconcileBody("e1"));
    expect((await collect(manager.events(pulled.operationId, undefined, never))).at(-1)).toMatchObject({
      type: "error",
      error: { code: "IMAGE_PULL_FAILED", message: "Could not pull traefik/whoami" },
    });
    failure = new Error("token=secret-value leaked by a tool");
    const hidden = await manager.start(reconcileBody("e2"));
    const [entry] = await collect(manager.events(hidden.operationId, undefined, never));
    expect(entry).toEqual({
      seq: 1,
      type: "error",
      error: { code: "INTERNAL_ERROR", message: "Unexpected agent failure" },
    });
  });

  test("forgets finished operations after the retention, never running ones", async () => {
    let clock = 0;
    const run: OperationRunner = async (body, ctx) =>
      body.idempotencyKey === "long" ? untilAborted(ctx.signal) : emptyReconcileReport();
    manager = createOperationManager({ run, retentionMs: 1000, now: () => clock });
    const running = await manager.start(reconcileBody("long"));
    const done = await manager.start(deployBody("short:deploy"));
    await collect(manager.events(done.operationId, undefined, never));

    clock = 5000;
    expect(() => manager?.events(done.operationId, undefined, never)).toThrow(
      expect.objectContaining({ code: "OPERATION_NOT_FOUND" })
    );
    expect(() => manager?.events(running.operationId, undefined, never)).not.toThrow();
    // The key is free again: a new operation starts.
    const again = await manager.start(deployBody("short:deploy"));
    expect(again.operationId).not.toBe(done.operationId);
    await expect(manager.cancel(Bun.randomUUIDv7())).rejects.toMatchObject({ code: "OPERATION_NOT_FOUND" });
  });

  test("stops waiting when the reader goes away, and bounds the journal", async () => {
    const runner = gatedRunner(0);
    manager = createOperationManager({ run: runner.run });
    const { operationId } = await manager.start(reconcileBody("k4"));
    const reader = new AbortController();
    const stream = collect(manager.events(operationId, undefined, reader.signal));
    reader.abort();
    expect(await stream).toEqual([]);
    runner.release();

    const chatty: OperationRunner = async (_body, ctx) => {
      for (let index = 0; index < 50; index++) ctx.emit({ type: "log", message: `line ${index}` });
      return emptyReconcileReport() satisfies ReconcileReport;
    };
    const bounded = createOperationManager({ run: chatty, maxEntries: 10 });
    try {
      const started = await bounded.start(reconcileBody("chatty"));
      const entries = await collect(bounded.events(started.operationId, undefined, never));
      expect(entries).toHaveLength(10);
      expect(entries.at(-2)).toMatchObject({ type: "event", event: { type: "warning" } });
      expect(entries.at(-1)?.type).toBe("result");
    } finally {
      bounded.close();
    }
  });
});
