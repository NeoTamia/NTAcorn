import { RedisClient } from "bun";
import {
  decodeNotificationJob,
  type BurstGuard,
  type NotificationJob,
  type NotificationQueue,
} from "@neotamia/ntacorn-notify";

// The notification queue and the burst guard on Redis (M5-H), apart from the deployment and webhook
// queues so that a slow channel never delays them.
//
// - `<prefix>:notifications:ready` is a list: LPUSH to enqueue, BRPOP to take (FIFO).
// - `<prefix>:notifications:delayed` is a sorted set of the retries, scored by the time they are due.
// - `<prefix>:notifications:sent:<channel>:<dedupKey hash>` is the burst guard: SET NX PX, so every
//   API process sharing the Redis sees the same window.

export interface RedisNotificationOptions {
  /** Key prefix, as the deployment queue's. Default "acorn". */
  prefix?: string | undefined;
  /** Longest BRPOP wait, which bounds how late a due retry is seen. Default 1000 ms. */
  pollMs?: number | undefined;
}

export interface RedisNotificationTransport {
  queue: NotificationQueue;
  guard: BurstGuard;
  /** The keys this transport writes, for tests that clean up after themselves. */
  keys: { ready: string; delayed: string; sent: string };
  close(): void;
}

/** Two connections: BRPOP blocks its own, so commands never wait behind it. */
export function createRedisNotificationTransport(
  url: string,
  options: RedisNotificationOptions = {}
): RedisNotificationTransport {
  const prefix = `${options.prefix ?? "acorn"}:notifications`;
  const keys = { ready: `${prefix}:ready`, delayed: `${prefix}:delayed`, sent: `${prefix}:sent:` };
  const pollSeconds = Math.max(0.05, (options.pollMs ?? 1000) / 1000);
  const commands = new RedisClient(url);
  const blocking = new RedisClient(url);

  /** Moves the due retries to the ready list. ZREM decides which process moves each one. */
  async function promoteDue(): Promise<void> {
    const due = await commands.zrangebyscore(keys.delayed, "-inf", Date.now(), "LIMIT", 0, 100);
    for (const member of due)
      if ((await commands.zrem(keys.delayed, member)) === 1) await commands.lpush(keys.ready, member);
  }

  const queue: NotificationQueue = {
    async enqueue(job: NotificationJob) {
      await commands.lpush(keys.ready, JSON.stringify(job));
    },
    async retry(job, delayMs) {
      await commands.zadd(keys.delayed, Date.now() + Math.max(0, delayMs), JSON.stringify(job));
    },
    async next({ signal, timeoutMs }) {
      const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
      while (!signal.aborted) {
        await promoteDue();
        const remaining = (deadline - Date.now()) / 1000;
        if (remaining <= 0) return null;
        const popped = await blocking.brpop(keys.ready, Math.min(pollSeconds, Math.max(0.05, remaining)));
        if (popped) {
          const job = decodeNotificationJob(popped[1]);
          if (job) return job;
        }
      }
      return null;
    },
    close() {
      commands.close();
      blocking.close();
    },
  };

  const guard: BurstGuard = {
    async claim(key, windowMs) {
      // The dedup key may be long and hold slugs: its hash keeps the Redis key short and plain.
      const digest = new Bun.CryptoHasher("sha256").update(key).digest("hex");
      const set = await commands.send("SET", [`${keys.sent}${digest}`, "1", "PX", String(windowMs), "NX"]);
      return set !== null;
    },
  };

  return { queue, guard, keys, close: () => queue.close() };
}
