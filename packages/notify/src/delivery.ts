import {
  AcornError,
  NOTIFICATION_DEDUP_WINDOW_MS,
  NOTIFICATION_MAX_ATTEMPTS,
  NotificationSchema,
  schemaIssues,
  type Notification,
  type NotificationChannelSettings,
  type Notifier,
} from "@neotamia/ntacorn-contracts";
import { isRetryableNotificationError } from "./support";

// Sending (M5-H): a notification goes to a queue once per channel, unless the burst guard saw the
// same one (same `dedupKey`) on that channel within the window; a worker then sends it, retrying a
// retryable failure with an exponential backoff, and records the channel's last success or failure.
// The queue and the guard are ports: Redis in the API, memory in tests.

/** One notification for one channel. `attempt` counts from 1. */
export interface NotificationJob {
  channelId: string;
  notification: Notification;
  attempt: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A job read back from the queue, or null for anything else (what an older version wrote). */
export function decodeNotificationJob(raw: string): NotificationJob | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { channelId, notification, attempt, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof channelId !== "string" || !UUID.test(channelId)) return null;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) return null;
  if (schemaIssues(NotificationSchema, notification).length > 0) return null;
  return { channelId, notification: notification as Notification, attempt };
}

export interface NotificationQueue {
  enqueue(job: NotificationJob): Promise<void>;
  /** Puts a job back, due after `delayMs`. */
  retry(job: NotificationJob, delayMs: number): Promise<void>;
  /** The next due job, or null once `timeoutMs` passed or `signal` aborted. */
  next(options: { signal: AbortSignal; timeoutMs?: number | undefined }): Promise<NotificationJob | null>;
  close(): void;
}

/** The burst guard of M5-H. */
export interface BurstGuard {
  /** True the first time `key` is seen within `windowMs`, false while it is still remembered. */
  claim(key: string, windowMs: number): Promise<boolean>;
}

/** The guard's key: per channel, so every channel gets its own first notification. */
export const burstKey = (channelId: string, notification: Pick<Notification, "dedupKey">): string =>
  `${channelId}:${notification.dedupKey}`;

export interface DispatchResult {
  queued: string[];
  /** Channels that got the same notification within the window. */
  suppressed: string[];
}

export interface NotificationDispatcher {
  dispatch(channelIds: readonly string[], notification: Notification): Promise<DispatchResult>;
}

export function createNotificationDispatcher(options: {
  queue: Pick<NotificationQueue, "enqueue">;
  guard: BurstGuard;
  /** NOTIFICATION_DEDUP_WINDOW_MS. */
  windowMs?: number | undefined;
}): NotificationDispatcher {
  const windowMs = options.windowMs ?? NOTIFICATION_DEDUP_WINDOW_MS;
  return {
    async dispatch(channelIds, notification) {
      const result: DispatchResult = { queued: [], suppressed: [] };
      for (const channelId of new Set(channelIds)) {
        if (windowMs > 0 && !(await options.guard.claim(burstKey(channelId, notification), windowMs))) {
          result.suppressed.push(channelId);
          continue;
        }
        await options.queue.enqueue({ channelId, notification, attempt: 1 });
        result.queued.push(channelId);
      }
      return result;
    },
  };
}

/** In-process guard, for tests and an API without Redis. */
export function createMemoryBurstGuard(now: () => number = Date.now): BurstGuard {
  const until = new Map<string, number>();
  return {
    async claim(key, windowMs) {
      const current = now();
      for (const [entry, expiry] of until) if (expiry <= current) until.delete(entry);
      if (until.has(key)) return false;
      until.set(key, current + windowMs);
      return true;
    },
  };
}

/** In-process queue, for tests. Delayed jobs become due on the given clock. */
export function createMemoryNotificationQueue(
  now: () => number = Date.now
): NotificationQueue & { jobs: NotificationJob[]; delayed: { job: NotificationJob; dueAt: number }[] } {
  const jobs: NotificationJob[] = [];
  const delayed: { job: NotificationJob; dueAt: number }[] = [];
  const promote = () => {
    const current = now();
    for (let index = delayed.length - 1; index >= 0; index--) {
      const entry = delayed[index];
      if (entry && entry.dueAt <= current) {
        delayed.splice(index, 1);
        jobs.push(entry.job);
      }
    }
  };
  return {
    jobs,
    delayed,
    async enqueue(job) {
      jobs.push(structuredClone(job));
    },
    async retry(job, delayMs) {
      delayed.push({ job: structuredClone(job), dueAt: now() + delayMs });
    },
    async next({ signal, timeoutMs }) {
      const deadline = Date.now() + (timeoutMs ?? 1_000);
      while (!signal.aborted && Date.now() < deadline) {
        promote();
        const job = jobs.shift();
        if (job) return job;
        await Bun.sleep(5);
      }
      return null;
    },
    close() {
      jobs.length = 0;
      delayed.length = 0;
    },
  };
}

/** Exponential backoff: `baseMs`, then four times longer each attempt, at most `maxMs`. */
export function retryDelayMs(attempt: number, baseMs = 2_000, maxMs = 300_000): number {
  return Math.min(maxMs, baseMs * 4 ** Math.max(0, attempt - 1));
}

/** What the delivery reads and records about a channel. */
export interface DeliveryChannels {
  findById(channelId: string): Promise<{ enabled: boolean } | null>;
  settings(channelId: string): Promise<NotificationChannelSettings | null>;
  markSent(channelId: string, at: Date): Promise<void>;
  markFailed(channelId: string, at: Date, message: string): Promise<void>;
}

export type DeliveryOutcome = "sent" | "retrying" | "failed" | "dropped";

export interface DeliveryReport {
  outcome: DeliveryOutcome;
  /** Stable code of the failure, for the logs. */
  errorCode?: string | undefined;
  /** HTTP status of the refusal, when there was one. */
  status?: number | undefined;
}

export interface NotificationDeliveryOptions {
  queue: Pick<NotificationQueue, "retry">;
  channels: DeliveryChannels;
  createNotifier(settings: NotificationChannelSettings): Notifier;
  /** NOTIFICATION_MAX_ATTEMPTS. */
  maxAttempts?: number | undefined;
  /** Delay before attempt `attempt + 1`. Default `retryDelayMs`. */
  backoff?: ((attempt: number) => number) | undefined;
  now?: (() => Date) | undefined;
}

/** A failure's message as the channel shows it: our own safe messages, a generic one otherwise. */
const safeMessage = (error: unknown) =>
  error instanceof AcornError ? error.message : "The notification could not be sent";

/**
 * Sends one job. A channel's refusal never throws: it is retried or recorded. Only the database can
 * make `deliver` throw, and the worker logs that; nothing reaches what emitted the event.
 */
export function createNotificationDelivery(options: NotificationDeliveryOptions) {
  const maxAttempts = options.maxAttempts ?? NOTIFICATION_MAX_ATTEMPTS;
  const backoff = options.backoff ?? retryDelayMs;
  const now = options.now ?? (() => new Date());
  return {
    async deliver(job: NotificationJob): Promise<DeliveryReport> {
      const channel = await options.channels.findById(job.channelId);
      if (!channel?.enabled) return { outcome: "dropped" };
      try {
        const settings = await options.channels.settings(job.channelId);
        if (!settings) return { outcome: "dropped" };
        await options.createNotifier(settings).send(job.notification);
      } catch (error) {
        const errorCode = error instanceof AcornError ? error.code : "INTERNAL_ERROR";
        const status =
          error instanceof AcornError && typeof error.details?.status === "number" ? error.details.status : undefined;
        if (isRetryableNotificationError(error) && job.attempt < maxAttempts) {
          await options.queue.retry({ ...job, attempt: job.attempt + 1 }, backoff(job.attempt));
          return { outcome: "retrying", errorCode, status };
        }
        await options.channels.markFailed(job.channelId, now(), safeMessage(error));
        return { outcome: "failed", errorCode, status };
      }
      // Outside the try: a send that went through is never retried, even if recording it fails.
      await options.channels.markSent(job.channelId, now());
      return { outcome: "sent" };
    },
  };
}

export type NotificationDelivery = ReturnType<typeof createNotificationDelivery>;
