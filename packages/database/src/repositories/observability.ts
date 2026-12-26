import type { EdgeStatsHourly, EdgeStatsQuery } from "@neotamia/ntacorn-contracts";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { Database } from "../client";
import { edgeStatsHourly } from "../schema";
import { opt } from "./support";

// Repositories of lot AB (spec M5 3.2, M5-G): hourly edge statistics, per server, host and hour.

export interface EdgeStatsRepository {
  /**
   * Writes each row as the whole of its hour, replacing what was stored (one statement). The
   * control plane recomputes the recent hours from the agent's minutes on every poll, so a
   * replacement keeps them exact whatever how often an hour is read, where adding would count a
   * minute once per poll.
   */
  record(rows: EdgeStatsHourly[]): Promise<void>;
  /** Hours in [since, until), oldest first. */
  list(query: Pick<EdgeStatsQuery, "host" | "serverId"> & { since: Date; until: Date }): Promise<EdgeStatsHourly[]>;
  /** Deletes the hours before `before` (retention). Returns how many went. */
  purge(before: Date): Promise<number>;
}

type Row = typeof edgeStatsHourly.$inferSelect;

function toHour(row: Row): EdgeStatsHourly {
  const p95Ms = opt(row.p95Ms);
  return {
    serverId: row.serverId,
    host: row.host,
    hour: row.hour,
    requests: row.requests,
    status2xx: row.status2xx,
    status3xx: row.status3xx,
    status4xx: row.status4xx,
    status5xx: row.status5xx,
    bytesOut: row.bytesOut,
    ...(p95Ms === undefined ? {} : { p95Ms }),
  };
}

/** The value the conflicting insert proposed, for ON CONFLICT DO UPDATE. */
const replaced = (column: string) => sql.raw(`excluded.${column}`);

export function createEdgeStatsRepository(db: Database): EdgeStatsRepository {
  return {
    async record(rows) {
      if (rows.length === 0) return;
      await db
        .insert(edgeStatsHourly)
        .values(
          rows.map(row => ({
            serverId: row.serverId,
            host: row.host,
            hour: row.hour,
            requests: row.requests,
            status2xx: row.status2xx,
            status3xx: row.status3xx,
            status4xx: row.status4xx,
            status5xx: row.status5xx,
            bytesOut: row.bytesOut,
            p95Ms: row.p95Ms ?? null,
          }))
        )
        .onConflictDoUpdate({
          target: [edgeStatsHourly.serverId, edgeStatsHourly.host, edgeStatsHourly.hour],
          set: {
            requests: replaced("requests"),
            status2xx: replaced("status_2xx"),
            status3xx: replaced("status_3xx"),
            status4xx: replaced("status_4xx"),
            status5xx: replaced("status_5xx"),
            bytesOut: replaced("bytes_out"),
            p95Ms: replaced("p95_ms"),
          },
        });
    },

    async list(query) {
      const rows = await db
        .select()
        .from(edgeStatsHourly)
        .where(
          and(
            gte(edgeStatsHourly.hour, query.since),
            lt(edgeStatsHourly.hour, query.until),
            query.host === undefined ? undefined : eq(edgeStatsHourly.host, query.host),
            query.serverId === undefined ? undefined : eq(edgeStatsHourly.serverId, query.serverId)
          )
        )
        .orderBy(asc(edgeStatsHourly.hour), asc(edgeStatsHourly.host), asc(edgeStatsHourly.serverId))
        .limit(10_000);
      return rows.map(toHour);
    },

    async purge(before) {
      const removed = await db
        .delete(edgeStatsHourly)
        .where(lt(edgeStatsHourly.hour, before))
        .returning({ host: edgeStatsHourly.host });
      return removed.length;
    },
  };
}

export function createObservabilityRepositories(db: Database) {
  return { edgeStats: createEdgeStatsRepository(db) };
}
