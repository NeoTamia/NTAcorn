import type { EdgeStatsHourly, EdgeStatsQuery } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "./support";

// Repositories of lot AB (spec M5 3.2, M5-G): hourly edge statistics. A typed proxy that throws
// NOT_IMPLEMENTED until AB implements it.

export interface EdgeStatsRepository {
  /** Adds the counts of each row to the stored hour (one statement); p95 is the larger one. */
  record(rows: EdgeStatsHourly[]): Promise<void>;
  list(query: EdgeStatsQuery & { since: Date; until: Date }): Promise<EdgeStatsHourly[]>;
  /** Deletes the hours before `before` (retention). Returns how many went. */
  purge(before: Date): Promise<number>;
}

export function createObservabilityRepositories() {
  return { edgeStats: notImplemented<EdgeStatsRepository>("edgeStats") };
}
