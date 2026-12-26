import { AcornError, type EdgeStatsList, type EdgeStatsQuery, type Principal } from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

// Edge statistics (lot AB, spec M5 3.2, M5-G): hourly aggregates of the edge's access logs, per
// server and host, read from `repositories.edgeStats` (written by observability/collector.ts).
// File logs per revision extend GET /deployments/:deploymentId/logs through the agent (M5-E,
// control-plane/logs.ts).

export interface ObservabilityService {
  /** Hours of every host, or of `query.host`; default the last 24 hours. */
  edgeStats(principal: Principal, query: EdgeStatsQuery): Promise<EdgeStatsList>;
  /** Hours of one domain's host, whatever the server. */
  domainStats(principal: Principal, domainId: string, query: EdgeStatsQuery): Promise<EdgeStatsList>;
}

const DAY_MS = 86_400_000;
/** The widest window one call reads. */
const MAX_WINDOW_MS = 92 * DAY_MS;

function windowOf(query: EdgeStatsQuery, now: number): { since: Date; until: Date } {
  const until = query.until === undefined ? new Date(now) : new Date(query.until);
  const from = query.since === undefined ? until.getTime() - DAY_MS : Date.parse(query.since);
  // Hours are stored by their start: the hour holding `since` is part of the window.
  const since = new Date(Math.floor(from / 3_600_000) * 3_600_000);
  if (since.getTime() >= until.getTime())
    throw new AcornError("VALIDATION_ERROR", "`since` must be earlier than `until`");
  if (until.getTime() - since.getTime() > MAX_WINDOW_MS)
    throw new AcornError("VALIDATION_ERROR", "The window of edge statistics is at most 92 days");
  return { since, until };
}

export function createObservabilityService(
  dependencies: ControlPlaneDependencies,
  options: { now?: () => number } = {}
): ObservabilityService {
  const { repositories } = dependencies;
  const now = options.now ?? Date.now;
  return {
    // The route's rule (read Server) already decided: no per-principal filtering here.
    async edgeStats(_principal, query) {
      const items = await repositories.edgeStats.list({
        host: query.host,
        serverId: query.serverId,
        ...windowOf(query, now()),
      });
      return { items };
    },
    async domainStats(_principal, domainId, query) {
      const domain = await repositories.domains.findById(domainId);
      if (!domain) throw new AcornError("DOMAIN_NOT_FOUND", `Domain ${domainId} not found`);
      const items = await repositories.edgeStats.list({
        host: domain.host,
        serverId: query.serverId,
        ...windowOf(query, now()),
      });
      return { items };
    },
  };
}
