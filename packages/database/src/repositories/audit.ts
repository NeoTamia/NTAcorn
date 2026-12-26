import type { AuditEventList, AuditLog, AuditQuery } from "@neotamia/ntacorn-contracts";
import type { Database } from "../client";
import { notImplemented } from "./support";

// Audit log of M4 (spec M4 2, lot V): table `audit_events`, append-only (a trigger refuses UPDATE).
// Ids are UUIDv7, so `before` pages by id. Actors are plain values: the trail outlives users.

export interface AuditEventRepository extends AuditLog {
  /** Most recent first, at most `limit` (default 100), filtered by the query. */
  list(query: AuditQuery): Promise<AuditEventList>;
  /** Deletes the events older than the retention. Returns how many went. */
  purge(options: { olderThanMs: number }): Promise<number>;
}

/** Lot V implements it on `audit_events`. */
export function createAuditEventRepository(_db: Database): AuditEventRepository {
  return notImplemented<AuditEventRepository>("auditEvents");
}
