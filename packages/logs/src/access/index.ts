import type { EdgeStatsMinute } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "../support";

// Edge statistics (M5-G): acorn-caddy writes JSON access logs; the agent reads them and aggregates
// per host and minute (requests, statuses, bytes, p95 of the duration). GET /v1/edge/stats returns
// the minutes; the control plane stores them as hourly aggregates (edge_stats_hourly).

export interface AccessLogAggregator {
  /** One line of Caddy's JSON access log; malformed lines are counted and skipped. */
  add(line: string): void;
  /** Complete minutes after `since`, oldest first. */
  minutes(since?: string | undefined): EdgeStatsMinute[];
  /** Forgets the minutes before `before`. */
  prune(before: string): void;
}

/** Stub until lot AB. */
export function createAccessLogAggregator(): AccessLogAggregator {
  return notImplemented("The access log aggregator");
}
