import { RedisClient } from "bun";
import { NormalizedGitEventSchema, type NormalizedGitEvent } from "@neotamia/ntacorn-contracts";
import { Type } from "typebox";
import { Value } from "typebox/value";

// Webhook queue (spec M3 4): POST /webhooks/github verifies and records a delivery, pushes its
// normalized events here and answers 202 at once; the Git worker takes them in order. A dedicated
// Redis list, apart from the deployment queue, so a burst of webhooks never delays deployments.

/** One verified webhook delivery and the events it normalized to. */
export interface GitEventJob {
  deliveryId: string;
  /** `X-GitHub-Event`. */
  event: string;
  events: NormalizedGitEvent[];
}

export interface GitEventQueue {
  enqueue(job: GitEventJob): Promise<void>;
  /** The oldest job, or null once `timeoutMs` passed or `signal` aborted. */
  next(options: { signal: AbortSignal; timeoutMs?: number | undefined }): Promise<GitEventJob | null>;
  close(): void;
}

const JobSchema = Type.Object(
  {
    deliveryId: Type.String({ minLength: 1, maxLength: 100 }),
    event: Type.String({ minLength: 1, maxLength: 100 }),
    events: Type.Array(NormalizedGitEventSchema),
  },
  { additionalProperties: false }
);

/** A job read back, or null for anything else: the list may hold what an older version wrote. */
export function decodeGitEventJob(raw: string): GitEventJob | null {
  try {
    const value: unknown = JSON.parse(raw);
    return Value.Check(JobSchema, value) ? value : null;
  } catch {
    return null;
  }
}

export interface RedisGitEventQueueOptions {
  /** Key prefix, as the deployment queue's. Default "acorn". */
  prefix?: string | undefined;
  /** Longest BRPOP wait. Default 1000 ms. */
  pollMs?: number | undefined;
}

/** LPUSH to enqueue, BRPOP to take: first in, first out. BRPOP blocks its own connection. */
export function createRedisGitEventQueue(url: string, options: RedisGitEventQueueOptions = {}): GitEventQueue {
  const key = `${options.prefix ?? "acorn"}:git:events`;
  const pollSeconds = Math.max(0.05, (options.pollMs ?? 1000) / 1000);
  const commands = new RedisClient(url);
  const blocking = new RedisClient(url);
  return {
    async enqueue(job) {
      await commands.lpush(key, JSON.stringify(job));
    },
    async next({ signal, timeoutMs }) {
      const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
      while (!signal.aborted) {
        const remaining = (deadline - Date.now()) / 1000;
        if (remaining <= 0) return null;
        const popped = await blocking.brpop(key, Math.min(pollSeconds, Math.max(0.05, remaining)));
        if (popped) {
          const job = decodeGitEventJob(popped[1]);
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
}

/** In-process queue, for unit tests. */
export function createMemoryGitEventQueue(): GitEventQueue & { jobs: GitEventJob[] } {
  const jobs: GitEventJob[] = [];
  return {
    jobs,
    async enqueue(job) {
      jobs.push(structuredClone(job));
    },
    async next({ signal, timeoutMs }) {
      const deadline = Date.now() + (timeoutMs ?? 1_000);
      while (!signal.aborted && Date.now() < deadline) {
        const job = jobs.shift();
        if (job) return job;
        await Bun.sleep(5);
      }
      return null;
    },
    close() {
      jobs.length = 0;
    },
  };
}
