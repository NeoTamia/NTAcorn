import { hostname } from "node:os";
import {
  AcornError,
  type DeploymentQueue,
  type DeploymentStore,
  type QueuedDeployment,
} from "@neotamia/ntacorn-contracts";
import type { DeploymentPipeline } from "@neotamia/ntacorn-core";
import { errorFields, log as defaultLog, type Logger } from "../logger";
import type { CancellationChannel } from "./cancellation";

// Deployment worker (spec 4.4, owner decision Q2). One dispatch loop takes queue entries while a slot
// is free and runs them through the pipeline; PostgreSQL decides who really owns a deployment (claim,
// lease). Entries Redis lost are recovered from the store by a periodic sweep.

export interface WorkerOptions {
  pipeline: DeploymentPipeline;
  store: DeploymentStore;
  queue: DeploymentQueue;
  cancellations: CancellationChannel;
  /** ACORN_DEPLOY_CONCURRENCY. */
  concurrency: number;
  /** Lease owner. Default `<hostname>:<pid>:<random>`. */
  owner?: string | undefined;
  /** Delay before retrying a deployment whose resource is busy. Default 2 s. */
  requeueDelayMs?: number | undefined;
  /** Period of the recovery sweep (expired leases, queued rows missing from Redis). Default 30 s. */
  sweepIntervalMs?: number | undefined;
  log?: Logger | undefined;
}

export interface DeploymentWorker {
  readonly owner: string;
  /** Recovers interrupted deployments, requeues the queued ones, then starts dispatching. */
  start(): Promise<void>;
  /**
   * Stops taking entries and waits for the running deployments, at most `timeoutMs`. They are not
   * cancelled: one still running when the process exits fails with INTERRUPTED once its lease expires.
   */
  stop(options?: { timeoutMs?: number | undefined }): Promise<void>;
  /** Runs the recovery once (also run periodically). */
  sweep(): Promise<void>;
  /** Deployments this worker is running. */
  running(): string[];
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function createDeploymentWorker(options: WorkerOptions): DeploymentWorker {
  const { pipeline, store, queue, cancellations } = options;
  const log = options.log ?? defaultLog;
  const owner = options.owner ?? `${hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  const concurrency = Math.max(1, options.concurrency);
  const requeueDelayMs = options.requeueDelayMs ?? 2_000;
  const stopping = new AbortController();
  const controllers = new Map<string, AbortController>();
  const tasks = new Set<Promise<void>>();
  let slotFreed: (() => void) | undefined;
  let loop: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => Promise<void>) | undefined;

  async function sweep(): Promise<void> {
    const interrupted = await pipeline.recoverInterrupted();
    if (interrupted.length > 0) log("warn", "worker.recovered_interrupted", { count: interrupted.length });
    // requeue() keeps one copy per deployment, so a sweep never piles up duplicates.
    const queued = await store.listQueued(500);
    for (const record of queued)
      if (!controllers.has(record.id))
        await queue.requeue({ deploymentId: record.id, resourceId: record.resourceId }, 0);
  }

  function launch(entry: QueuedDeployment): void {
    const controller = new AbortController();
    controllers.set(entry.deploymentId, controller);
    const task = pipeline
      .run(entry.deploymentId, { owner, signal: controller.signal })
      .then(async result => {
        if (result.outcome === "not_claimed") {
          // Another deployment of the resource is in flight, or this one is no longer queued.
          const record = await store.get(entry.deploymentId);
          if (record?.status === "queued") await queue.requeue(entry, requeueDelayMs);
          return;
        }
        log(result.outcome === "active" ? "info" : "warn", "deployment.finished", {
          deploymentId: entry.deploymentId,
          resourceId: entry.resourceId,
          outcome: result.outcome,
          ...(result.outcome === "failed" ? { errorCode: result.error.code } : {}),
        });
      })
      .catch(error => {
        log("error", "deployment.run_failed", { deploymentId: entry.deploymentId, ...errorFields(error) });
      })
      .finally(() => {
        controllers.delete(entry.deploymentId);
        tasks.delete(task);
        slotFreed?.();
      });
    tasks.add(task);
  }

  async function dispatch(): Promise<void> {
    while (!stopping.signal.aborted) {
      if (tasks.size >= concurrency) {
        // Woken by a finished deployment or by stop().
        await new Promise<void>(resolve => {
          slotFreed = resolve;
        });
        slotFreed = undefined;
        continue;
      }
      let entry: QueuedDeployment | null = null;
      try {
        entry = await queue.next({ signal: stopping.signal, timeoutMs: 5_000 });
      } catch (error) {
        log("error", "worker.queue_failed", errorFields(error));
        await sleep(1_000);
      }
      // A duplicate of a deployment this worker already runs is dropped: the pipeline owns it.
      if (entry && !controllers.has(entry.deploymentId)) launch(entry);
    }
  }

  return {
    owner,
    async start() {
      unsubscribe = await cancellations.subscribe(deploymentId => {
        controllers.get(deploymentId)?.abort(new AcornError("CANCELLED", "Cancelled on request"));
      });
      await sweep();
      timer = setInterval(() => {
        sweep().catch(error => log("error", "worker.sweep_failed", errorFields(error)));
      }, options.sweepIntervalMs ?? 30_000);
      loop = dispatch();
      log("info", "worker.started", { concurrency });
    },
    async stop({ timeoutMs = 20_000 } = {}) {
      stopping.abort();
      slotFreed?.();
      clearInterval(timer);
      await unsubscribe?.().catch(() => undefined);
      await loop;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        Promise.allSettled(tasks).then(() => true),
        new Promise<boolean>(resolve => {
          deadline = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
      clearTimeout(deadline);
      log(finished ? "info" : "warn", "worker.stopped", { count: tasks.size });
    },
    sweep,
    running: () => [...controllers.keys()],
  };
}
