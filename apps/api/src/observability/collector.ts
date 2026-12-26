import type { AgentRegistry, EdgeStatsHourly, EdgeStatsMinute, Server } from "@neotamia/ntacorn-contracts";
import type { EdgeStatsRepository } from "@neotamia/ntacorn-database";
import { errorFields, type Logger } from "../logger";

// Hourly edge statistics (lot AB, M5-G): every minute, the complete minutes of each online server's
// edge are read from its agent (GET /v1/edge/stats) and folded into hours. The hours read are
// written whole (EdgeStatsRepository.record replaces them): the agent keeps three hours of
// minutes, so the current and the previous hour are recomputed from complete data on each poll,
// and a poll that runs twice, or again after a restart of the API, never counts a minute twice.

export interface EdgeStatsCollectorOptions {
  servers: { list(): Promise<Server[]> };
  edgeStats: EdgeStatsRepository;
  agents: Pick<AgentRegistry, "forServer">;
  log: Logger;
  /** Poll period. Default one minute. */
  intervalMs?: number | undefined;
  /** Hours kept in the database. Default EDGE_STATS_RETENTION_DAYS. */
  retentionDays?: number | undefined;
  now?: (() => number) | undefined;
}

export interface EdgeStatsCollector {
  start(): void;
  /** One poll of every server (tests, and each tick). */
  collect(): Promise<void>;
  stop(): Promise<void>;
}

const HOUR_MS = 3_600_000;
/** How long the hourly statistics are kept. */
export const EDGE_STATS_RETENTION_DAYS = 90;
/**
 * Hours recomputed by a poll, the current one included. The first poll of the process goes back
 * further, to the oldest hour the agents still hold whole (they keep three), so that the hours of
 * an API restart are not lost.
 */
const RECENT_HOURS = 2;
const FIRST_HOURS = 3;

/** The minutes of one server, as whole hours. p95 of an hour is the largest of its minutes'. */
export function hoursOf(serverId: string, minutes: EdgeStatsMinute[]): EdgeStatsHourly[] {
  const hours = new Map<string, EdgeStatsHourly>();
  for (const minute of minutes) {
    const start = Math.floor(Date.parse(minute.minute) / HOUR_MS) * HOUR_MS;
    const key = `${minute.host} ${start}`;
    const hour = hours.get(key) ?? {
      serverId,
      host: minute.host,
      hour: new Date(start),
      requests: 0,
      status2xx: 0,
      status3xx: 0,
      status4xx: 0,
      status5xx: 0,
      bytesOut: 0,
    };
    hour.requests += minute.requests;
    hour.status2xx += minute.status2xx;
    hour.status3xx += minute.status3xx;
    hour.status4xx += minute.status4xx;
    hour.status5xx += minute.status5xx;
    hour.bytesOut += minute.bytesOut;
    if (minute.p95Ms !== undefined) hour.p95Ms = Math.max(hour.p95Ms ?? 0, minute.p95Ms);
    hours.set(key, hour);
  }
  return [...hours.values()];
}

export function createEdgeStatsCollector(options: EdgeStatsCollectorOptions): EdgeStatsCollector {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? 60_000;
  const retentionMs = (options.retentionDays ?? EDGE_STATS_RETENTION_DAYS) * 24 * HOUR_MS;
  const polled = new Set<string>();
  /** Servers whose last poll failed: logged once per outage. */
  const failing = new Set<string>();
  let lastPurge = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;

  async function collectServer(server: Server): Promise<void> {
    const agent = options.agents.forServer(server.id);
    if (!agent.edgeStats) return;
    const hours = polled.has(server.id) ? RECENT_HOURS : FIRST_HOURS;
    const since = Math.floor(now() / HOUR_MS) * HOUR_MS - (hours - 1) * HOUR_MS;
    const minutes = await agent.edgeStats(new Date(since).toISOString());
    // Only whole hours from `since` on: an hour that began before was not read entirely.
    const rows = hoursOf(server.id, minutes).filter(hour => hour.hour.getTime() >= since);
    await options.edgeStats.record(rows);
    polled.add(server.id);
  }

  async function collect(): Promise<void> {
    let servers: Server[];
    try {
      servers = (await options.servers.list()).filter(server => server.status === "online");
    } catch (error) {
      options.log("warn", "edge_stats.collect_failed", errorFields(error));
      return;
    }
    await Promise.all(
      servers.map(async server => {
        try {
          await collectServer(server);
          if (failing.delete(server.id)) options.log("info", "edge_stats.collect_resumed", { serverId: server.id });
        } catch (error) {
          if (!failing.has(server.id))
            options.log("warn", "edge_stats.collect_failed", { serverId: server.id, ...errorFields(error) });
          failing.add(server.id);
        }
      })
    );
    if (now() - lastPurge >= 24 * HOUR_MS) {
      lastPurge = now();
      try {
        const count = await options.edgeStats.purge(new Date(now() - retentionMs));
        if (count > 0) options.log("info", "edge_stats.purged", { count });
      } catch (error) {
        options.log("warn", "edge_stats.purge_failed", errorFields(error));
      }
    }
  }

  const tick = () => {
    running ??= collect().finally(() => {
      running = undefined;
    });
  };

  return {
    start() {
      if (timer) return;
      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    collect,
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
