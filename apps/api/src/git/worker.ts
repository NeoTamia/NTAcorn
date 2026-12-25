import { CI_POLL_INTERVAL_MS, type NormalizedGitEvent } from "@neotamia/ntacorn-contracts";
import { errorFields, type Logger } from "../logger";
import type { GitEventQueue } from "./queue";
import { isTransientGitError } from "./reporting";

// Git worker (spec M3 4, 5): takes the webhook jobs one at a time, in the order GitHub delivered
// them, and runs the periodic work of the integration: the CI poll (M3-H), the preview TTL sweeper
// (M3-F) and the purge of old delivery ids (I31).

export interface GitWorkerOptions {
  queue: GitEventQueue;
  /** One normalized event (the trigger engine). */
  handle(event: NormalizedGitEvent): Promise<void>;
  /** The CI poll: expired triggers go, the others ask for their CI state. */
  pollCi(): Promise<void>;
  /** Removes the previews past their TTL. */
  sweepPreviews(): Promise<unknown>;
  /** Forgets delivery ids past their retention. */
  purgeDeliveries(): Promise<unknown>;
  /** Default CI_POLL_INTERVAL_MS (60 s). */
  pollMs?: number | undefined;
  /** Default 60 s. */
  sweepMs?: number | undefined;
  /** Default one hour. */
  purgeMs?: number | undefined;
  /** Attempts of an event failing with a provider outage before it is given up. Default 3. */
  attempts?: number | undefined;
  /** Delay before an outage is retried. Default 5 s. */
  retryDelayMs?: number | undefined;
  log: Logger;
}

export interface GitWorker {
  start(): void;
  stop(): Promise<void>;
}

export function createGitWorker(options: GitWorkerOptions): GitWorker {
  const { queue, log } = options;
  const attempts = options.attempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const stopping = new AbortController();
  const timers: ReturnType<typeof setInterval>[] = [];
  const running = new Set<Promise<void>>();
  let loop: Promise<void> | undefined;

  /** One event, retried while the provider is out (GIT_PROVIDER_UNAVAILABLE, or retryable). */
  async function handle(event: NormalizedGitEvent): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await options.handle(event);
        return;
      } catch (error) {
        if (!isTransientGitError(error) || attempt >= attempts || stopping.signal.aborted) {
          log("error", "git.event_failed", { reason: event.type, ...errorFields(error) });
          return;
        }
        log("warn", "git.event_retried", { reason: event.type, count: attempt, ...errorFields(error) });
        await Bun.sleep(retryDelayMs * attempt);
      }
    }
  }

  async function dispatch(): Promise<void> {
    while (!stopping.signal.aborted) {
      let job: Awaited<ReturnType<GitEventQueue["next"]>> = null;
      try {
        job = await queue.next({ signal: stopping.signal, timeoutMs: 5_000 });
      } catch (error) {
        log("error", "git.queue_failed", errorFields(error));
        await Bun.sleep(1_000);
      }
      if (job) for (const event of job.events) await handle(event);
    }
  }

  /** Periodic work never overlaps itself: a slow round skips the next tick. */
  function every(ms: number, task: string, work: () => Promise<unknown>) {
    let busy = false;
    timers.push(
      setInterval(() => {
        if (busy) return;
        busy = true;
        const round = work()
          .then(() => undefined)
          .catch(error => log("error", "task.failed", { task, ...errorFields(error) }))
          .finally(() => {
            busy = false;
            running.delete(round);
          });
        running.add(round);
      }, ms)
    );
  }

  return {
    start() {
      loop = dispatch();
      every(options.pollMs ?? CI_POLL_INTERVAL_MS, "git.ci_poll", options.pollCi);
      every(options.sweepMs ?? 60_000, "git.preview_sweep", options.sweepPreviews);
      every(options.purgeMs ?? 3_600_000, "git.delivery_purge", options.purgeDeliveries);
      log("info", "git.worker_started");
    },
    async stop() {
      stopping.abort();
      for (const timer of timers) clearInterval(timer);
      await loop;
      await Promise.allSettled(running);
    },
  };
}
