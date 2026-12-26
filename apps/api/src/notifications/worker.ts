import type { NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import type { Repositories } from "@neotamia/ntacorn-database";
import {
  createNotificationDelivery,
  createNotifier,
  retryDelayMs,
  type NotificationDelivery,
  type NotificationQueue,
} from "@neotamia/ntacorn-notify";
import { errorFields, type Logger } from "../logger";

// The notification worker (M5-H): takes the queued jobs one at a time and sends them. A failure is
// retried with backoff (`retryDelayMs`), then recorded on the channel, which the UI shows. Nothing
// here ever reaches a deployment: the bus subscriber only enqueued.

export interface NotificationDeliveryDependencies {
  repositories: Pick<Repositories, "notificationChannels">;
  queue: NotificationQueue;
  /** Tests: the notifiers. Default `createNotifier` of @neotamia/ntacorn-notify. */
  createNotifier?: ((settings: NotificationChannelSettings) => Notifier) | undefined;
  /** NOTIFICATION_RETRY_BASE_MS: the first retry's delay, four times longer each attempt. */
  retryBaseMs?: number | undefined;
  maxAttempts?: number | undefined;
}

export function createChannelDelivery(dependencies: NotificationDeliveryDependencies): NotificationDelivery {
  const channels = dependencies.repositories.notificationChannels;
  return createNotificationDelivery({
    queue: dependencies.queue,
    channels,
    createNotifier: dependencies.createNotifier ?? (settings => createNotifier(settings)),
    backoff: attempt => retryDelayMs(attempt, dependencies.retryBaseMs),
    maxAttempts: dependencies.maxAttempts,
  });
}

export interface NotificationWorker {
  start(): void;
  /** Lets the job in progress finish. */
  stop(): Promise<void>;
  /** Sends every job due now, then returns (tests). */
  drain(): Promise<number>;
}

export function createNotificationWorker(
  dependencies: NotificationDeliveryDependencies & { log: Logger; pollMs?: number | undefined }
): NotificationWorker {
  const { queue, log } = dependencies;
  const delivery = createChannelDelivery(dependencies);
  const controller = new AbortController();
  let loop: Promise<void> | undefined;

  async function handle(job: Awaited<ReturnType<NotificationQueue["next"]>>): Promise<void> {
    if (!job) return;
    const fields = { channelId: job.channelId, notificationEvent: job.notification.event, attempt: job.attempt };
    try {
      const report = await delivery.deliver(job);
      const level = report.outcome === "failed" ? "warn" : "info";
      log(level, `notification.${report.outcome}`, {
        ...fields,
        ...(report.errorCode ? { errorCode: report.errorCode } : {}),
        ...(report.status === undefined ? {} : { status: report.status }),
      });
    } catch (error) {
      // The database failed while reading or recording the channel: the job is lost, never retried twice.
      log("error", "notification.delivery_failed", { ...fields, ...errorFields(error) });
    }
  }

  return {
    start() {
      if (loop) return;
      loop = (async () => {
        while (!controller.signal.aborted) {
          try {
            await handle(await queue.next({ signal: controller.signal, timeoutMs: dependencies.pollMs ?? 1_000 }));
          } catch (error) {
            log("error", "notification.queue_failed", errorFields(error));
            await Bun.sleep(1_000);
          }
        }
      })();
    },
    async stop() {
      controller.abort();
      await loop;
    },
    async drain() {
      const signal = new AbortController().signal;
      let count = 0;
      for (
        let job = await queue.next({ signal, timeoutMs: 50 });
        job;
        job = await queue.next({ signal, timeoutMs: 50 })
      ) {
        await handle(job);
        count += 1;
      }
      return count;
    },
  };
}
