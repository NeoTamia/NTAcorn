import type { AccessLogAggregator } from ".";
import { compareTimestamps, isIdleTimeout, sleep, type LogsLogger } from "../support";
import { followContainerOutput } from "./docker";

export interface EdgeAccessLogOptions {
  aggregator: AccessLogAggregator;
  /** The edge container (ACORN_EDGE_CONTAINER). */
  container: string;
  socketPath?: string | undefined;
  /** How far back the first read goes: the minutes the aggregator keeps. Default 3 hours. */
  backfillMs?: number | undefined;
  /** Delay before reading again once the edge stopped or was unreachable; doubles up to 30 s. */
  retryMs?: number | undefined;
  signal: AbortSignal;
  log?: LogsLogger | undefined;
  now?: (() => number) | undefined;
}

const MAX_RETRY_MS = 30_000;

/**
 * Feeds the aggregator with the edge's access log until `signal` aborts. The first read goes back
 * `backfillMs`, so that the minutes of the current hours survive a restart of the agent; after a
 * restart of the edge it resumes after the last line read.
 */
export async function followEdgeAccessLog(options: EdgeAccessLogOptions): Promise<void> {
  const now = options.now ?? Date.now;
  const minRetry = options.retryMs ?? 1_000;
  let retry = minRetry;
  let last: string | undefined;
  let sinceSeconds = (now() - (options.backfillMs ?? 3 * 3_600_000)) / 1000;
  let failures = 0;
  while (!options.signal.aborted) {
    let read = false;
    try {
      for await (const line of followContainerOutput({
        container: options.container,
        socketPath: options.socketPath,
        sinceSeconds,
        signal: options.signal,
      })) {
        // `since` has a one second resolution: the lines of that second already read come again.
        if (last !== undefined && compareTimestamps(line.at, last) <= 0) continue;
        last = line.at;
        read = true;
        options.aggregator.add(line.text);
      }
      failures = 0;
    } catch (error) {
      if (options.signal.aborted) break;
      if (isIdleTimeout(error)) read = true;
      // Logged once per outage, not on every retry.
      else if (failures++ === 0)
        options.log?.("warn", "edge_stats.read_failed", {
          host: options.container,
          errorType: error instanceof Error ? error.name : "UnknownError",
        });
    }
    if (last !== undefined) sinceSeconds = Date.parse(last) / 1000;
    retry = read ? minRetry : Math.min(retry * 2, MAX_RETRY_MS);
    await sleep(retry, options.signal);
  }
}
