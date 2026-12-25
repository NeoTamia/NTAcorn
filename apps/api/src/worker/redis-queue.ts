import { RedisClient } from "bun";
import type { DeploymentQueue, QueuedDeployment } from "@neotamia/ntacorn-contracts";

// DeploymentQueue on Redis (owner decision Q2). Redis only dispatches ids: statuses, leases and
// ordering stay in PostgreSQL, and a lost entry is recovered from DeploymentStore.listQueued.
//
// - `<prefix>:deployments:ready` is a list: LPUSH to enqueue, BRPOP to take (FIFO).
// - `<prefix>:deployments:delayed` is a sorted set scored by the time an entry is due. Members are
//   the encoded entries, so requeueing the same deployment twice keeps one copy.

export interface RedisDeploymentQueue extends DeploymentQueue {
  close(): void;
}

export interface RedisQueueOptions {
  /** Key prefix, so tests and instances sharing one Redis do not collide. Default "acorn". */
  prefix?: string | undefined;
  /** Longest BRPOP wait, which bounds how late an abort or a due delayed entry is seen. Default 1000 ms. */
  pollMs?: number | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fixed key order: the encoding is the sorted-set member, so equal entries must encode equally. */
const encode = (entry: QueuedDeployment) =>
  JSON.stringify({ deploymentId: entry.deploymentId, resourceId: entry.resourceId });

function decode(raw: string): QueuedDeployment | null {
  try {
    const value = JSON.parse(raw) as Partial<QueuedDeployment>;
    if (typeof value.deploymentId === "string" && typeof value.resourceId === "string")
      if (UUID.test(value.deploymentId) && UUID.test(value.resourceId))
        return { deploymentId: value.deploymentId, resourceId: value.resourceId };
  } catch {
    // Not ours: dropped below.
  }
  return null;
}

/**
 * Uses two connections: BRPOP blocks its connection, so commands never wait behind it. One `next`
 * at a time is expected (the worker has a single dispatch loop); concurrent calls are served in turn.
 */
export function createRedisDeploymentQueue(url: string, options: RedisQueueOptions = {}): RedisDeploymentQueue {
  const prefix = options.prefix ?? "acorn";
  const pollSeconds = Math.max(0.05, (options.pollMs ?? 1000) / 1000);
  const ready = `${prefix}:deployments:ready`;
  const delayed = `${prefix}:deployments:delayed`;
  const commands = new RedisClient(url);
  const blocking = new RedisClient(url);

  /** Moves the due delayed entries to the ready list. ZREM decides which caller moves each one. */
  async function promoteDue(): Promise<void> {
    const due = await commands.zrangebyscore(delayed, "-inf", Date.now(), "LIMIT", 0, 100);
    for (const member of due) if ((await commands.zrem(delayed, member)) === 1) await commands.lpush(ready, member);
  }

  return {
    async enqueue(entry) {
      await commands.lpush(ready, encode(entry));
    },
    async requeue(entry, delayMs = 0) {
      await commands.zadd(delayed, Date.now() + Math.max(0, delayMs), encode(entry));
    },
    async next({ signal, timeoutMs }) {
      const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
      while (!signal.aborted) {
        await promoteDue();
        const remaining = (deadline - Date.now()) / 1000;
        if (remaining <= 0) return null;
        const popped = await blocking.brpop(ready, Math.min(pollSeconds, Math.max(0.05, remaining)));
        if (popped) {
          const entry = decode(popped[1]);
          if (entry) return entry;
        }
      }
      return null;
    },
    close() {
      commands.close();
      blocking.close();
    },
  };
}
