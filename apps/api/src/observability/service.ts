import { AcornError, type EdgeStatsList, type EdgeStatsQuery, type Principal } from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

// Edge statistics (lot AB, spec M5 3.2, M5-G): hourly aggregates of the edge's access logs, per
// server and host, read from `repositories.edgeStats`. File logs per revision extend the existing
// GET /deployments/:deploymentId/logs through the agent (M5-E). Answers 501 until AB.

const later = (what: string): never => {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AB)`);
};

export interface ObservabilityService {
  /** Hours of every host, or of `query.host`; default the last 24 hours. */
  edgeStats(principal: Principal, query: EdgeStatsQuery): Promise<EdgeStatsList>;
  /** Hours of one domain's host, whatever the server. */
  domainStats(principal: Principal, domainId: string, query: EdgeStatsQuery): Promise<EdgeStatsList>;
}

export function createObservabilityService(_dependencies: ControlPlaneDependencies): ObservabilityService {
  return {
    edgeStats: async () => later("Edge statistics"),
    domainStats: async () => later("Domain statistics"),
  };
}
