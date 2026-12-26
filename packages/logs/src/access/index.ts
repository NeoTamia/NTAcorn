import { isHostname, type EdgeStatsMinute } from "@neotamia/ntacorn-contracts";

// Edge statistics (M5-G): acorn-caddy writes JSON access logs; the agent reads them and aggregates
// per host and minute (requests, statuses, bytes, p95 of the duration). GET /v1/edge/stats returns
// the minutes; the control plane stores them as hourly aggregates (edge_stats_hourly).

export { followContainerOutput, type ContainerOutputLine, type FollowContainerOptions } from "./docker";
export { followEdgeAccessLog, type EdgeAccessLogOptions } from "./follow";

export interface AccessLogAggregator {
  /** One line of Caddy's JSON access log; malformed lines are counted and skipped. */
  add(line: string): void;
  /** Complete minutes from `since` (inclusive), oldest first. */
  minutes(since?: string | undefined): EdgeStatsMinute[];
  /** Forgets the minutes before `before`. */
  prune(before: string): void;
  /** Lines skipped: not an access log entry, malformed, or beyond the host cap of their minute. */
  readonly skipped: number;
}

export interface AccessLogAggregatorOptions {
  /** Clock deciding which minutes are complete (tests). */
  now?: (() => number) | undefined;
  /** Minutes kept in memory. Default 3 hours: the control plane polls every minute. */
  retentionMs?: number | undefined;
  /** Hosts counted per minute: the Host header is the client's, so its cardinality is bounded. Default 1000. */
  maxHostsPerMinute?: number | undefined;
  /** Durations kept per host and minute for the p95 (a uniform reservoir beyond). Default 2048. */
  samples?: number | undefined;
}

export const ACCESS_LOG_RETENTION_MS = 3 * 3_600_000;
const MINUTE_MS = 60_000;

interface Bucket {
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  bytesOut: number;
  durations: number[];
}

/** A Caddy access log entry, as far as the statistics use it. */
interface AccessEntry {
  ts: number;
  host: string;
  status: number;
  size: number;
  durationMs: number;
}

/** The host of a Host header: lowercase, without port nor trailing dot. Undefined when not a hostname. */
export function hostOf(header: string): string | undefined {
  let host = header.trim().toLowerCase();
  if (host.startsWith("[")) return undefined;
  const colon = host.lastIndexOf(":");
  if (colon !== -1) host = host.slice(0, colon);
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host.length > 0 && host.length <= 253 && isHostname(host) ? host : undefined;
}

function entryOf(text: string): AccessEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.logger !== "string" || !entry.logger.startsWith("http.log.access")) return undefined;
  const request = entry.request as Record<string, unknown> | undefined;
  const { ts, status, size, duration } = entry;
  if (typeof ts !== "number" || typeof status !== "number" || typeof request?.host !== "string") return undefined;
  const host = hostOf(request.host);
  if (!host) return undefined;
  return {
    ts,
    host,
    status,
    size: typeof size === "number" && size > 0 ? size : 0,
    // Caddy's JSON encoder writes durations in seconds.
    durationMs: typeof duration === "number" && duration > 0 ? duration * 1000 : 0,
  };
}

/** Nearest-rank 95th percentile, rounded to the microsecond. */
function p95(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.toSorted((a, b) => a - b);
  const value = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  return Math.round(value * 1000) / 1000;
}

export function createAccessLogAggregator(options: AccessLogAggregatorOptions = {}): AccessLogAggregator {
  const now = options.now ?? Date.now;
  const retentionMs = options.retentionMs ?? ACCESS_LOG_RETENTION_MS;
  const maxHosts = options.maxHostsPerMinute ?? 1000;
  const samples = options.samples ?? 2048;
  const minutes = new Map<number, Map<string, Bucket>>();
  let skipped = 0;
  let lastSweep = 0;

  function sweep(): void {
    const at = now();
    if (at - lastSweep < MINUTE_MS) return;
    lastSweep = at;
    for (const minute of minutes.keys()) if (minute < at - retentionMs) minutes.delete(minute);
  }

  return {
    add(line) {
      sweep();
      const entry = entryOf(line);
      const minute = entry ? Math.floor((entry.ts * 1000) / MINUTE_MS) * MINUTE_MS : 0;
      if (!entry || minute < now() - retentionMs) {
        skipped += 1;
        return;
      }
      let hosts = minutes.get(minute);
      if (!hosts) {
        hosts = new Map();
        minutes.set(minute, hosts);
      }
      let bucket = hosts.get(entry.host);
      if (!bucket) {
        if (hosts.size >= maxHosts) {
          skipped += 1;
          return;
        }
        bucket = { requests: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, bytesOut: 0, durations: [] };
        hosts.set(entry.host, bucket);
      }
      bucket.requests += 1;
      const family = Math.floor(entry.status / 100);
      if (family === 2) bucket.status2xx += 1;
      else if (family === 3) bucket.status3xx += 1;
      else if (family === 4) bucket.status4xx += 1;
      else if (family === 5) bucket.status5xx += 1;
      bucket.bytesOut += entry.size;
      // Algorithm R: every duration has the same chance to stay in the reservoir.
      if (bucket.durations.length < samples) bucket.durations.push(entry.durationMs);
      else {
        const slot = Math.floor(Math.random() * bucket.requests);
        if (slot < samples) bucket.durations[slot] = entry.durationMs;
      }
    },

    minutes(since) {
      const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
      const complete = Math.floor(now() / MINUTE_MS) * MINUTE_MS;
      const result: EdgeStatsMinute[] = [];
      for (const minute of [...minutes.keys()].toSorted((a, b) => a - b)) {
        if (minute < from || minute >= complete) continue;
        const hosts = minutes.get(minute) ?? new Map<string, Bucket>();
        for (const [host, bucket] of [...hosts].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
          const percentile = p95(bucket.durations);
          result.push({
            host,
            minute: new Date(minute).toISOString(),
            requests: bucket.requests,
            status2xx: bucket.status2xx,
            status3xx: bucket.status3xx,
            status4xx: bucket.status4xx,
            status5xx: bucket.status5xx,
            bytesOut: bucket.bytesOut,
            ...(percentile === undefined ? {} : { p95Ms: percentile }),
          });
        }
      }
      return result;
    },

    prune(before) {
      const limit = Date.parse(before);
      for (const minute of minutes.keys()) if (minute < limit) minutes.delete(minute);
    },

    get skipped() {
      return skipped;
    },
  };
}
