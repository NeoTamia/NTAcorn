import { RedisClient } from "bun";

/**
 * Cancellation of a deployment a worker is running: the API publishes the id, the worker holding it
 * aborts the signal given to `pipeline.run`. Queued deployments are cancelled in PostgreSQL instead.
 */
export interface CancellationChannel {
  request(deploymentId: string): Promise<void>;
  /** Returns the unsubscribe function. */
  subscribe(handler: (deploymentId: string) => void): Promise<() => Promise<void>>;
  close(): void;
}

/** In-process channel, for a single API process without Redis and for tests. */
export function createLocalCancellationChannel(): CancellationChannel {
  const handlers = new Set<(deploymentId: string) => void>();
  return {
    async request(deploymentId) {
      for (const handler of handlers) handler(deploymentId);
    },
    async subscribe(handler) {
      handlers.add(handler);
      return async () => {
        handlers.delete(handler);
      };
    },
    close() {
      handlers.clear();
    },
  };
}

/** Redis pub/sub channel: every worker process sees the request; the one running the deployment acts. */
export function createRedisCancellationChannel(url: string, options: { prefix?: string } = {}): CancellationChannel {
  const channel = `${options.prefix ?? "acorn"}:deployments:cancel`;
  const publisher = new RedisClient(url);
  // A subscribed connection only accepts pub/sub commands, hence its own client.
  let subscriber: RedisClient | undefined;
  return {
    async request(deploymentId) {
      await publisher.publish(channel, deploymentId);
    },
    async subscribe(handler) {
      subscriber ??= new RedisClient(url);
      const listener = (message: string) => handler(message);
      await subscriber.subscribe(channel, listener);
      return async () => {
        await subscriber?.unsubscribe(channel, listener);
      };
    },
    close() {
      publisher.close();
      subscriber?.close();
    },
  };
}
