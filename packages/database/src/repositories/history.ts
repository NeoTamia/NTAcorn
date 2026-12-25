import {
  IN_FLIGHT_STATUSES,
  type DeploymentEvent,
  type DeploymentRecord,
  type DeploymentStatus,
} from "@neotamia/ntacorn-contracts";
import { and, asc, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../client";
import { deploymentEvents, deployments } from "../schema";
import type { DeploymentHistoryRepository } from "./catalog";
import { toRecord } from "./deployments";
import { compact, opt } from "./support";

/** Read side of deployments for the API: the pipeline writes through DeploymentStore only. */
export function createDeploymentHistoryRepository(db: Database): DeploymentHistoryRepository {
  const byStatus = async (resourceIds: string[], statuses: DeploymentStatus[]) => {
    if (resourceIds.length === 0) return [];
    const rows = await db
      .select()
      .from(deployments)
      .where(and(inArray(deployments.resourceId, resourceIds), inArray(deployments.status, statuses)))
      .orderBy(asc(deployments.revision));
    return rows.map(toRecord);
  };

  return {
    async listByResource(resourceId, limit = 50) {
      const rows = await db
        .select()
        .from(deployments)
        .where(eq(deployments.resourceId, resourceId))
        .orderBy(desc(deployments.revision))
        .limit(limit);
      return rows.map(toRecord);
    },
    async findActive(resourceId): Promise<DeploymentRecord | null> {
      return (await byStatus([resourceId], ["active"]))[0] ?? null;
    },
    async findCurrent(resourceId): Promise<DeploymentRecord | null> {
      const active = (await byStatus([resourceId], ["active"]))[0];
      if (active) return active;
      // A recreate deployment supersedes the active one before it applies (the old containers are
      // replaced): the last deployment superseded since a starting or verifying one was claimed.
      const [row] = await db
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.resourceId, resourceId),
            eq(deployments.status, "superseded"),
            isNotNull(deployments.activatedAt),
            sql`exists (select 1 from ${deployments} as next where next.resource_id = ${deployments.resourceId}
              and next.status in ('starting', 'verifying') and next.revision > ${deployments.revision}
              and next.started_at <= ${deployments.finishedAt})`
          )
        )
        .orderBy(desc(deployments.activatedAt))
        .limit(1);
      return row ? toRecord(row) : null;
    },
    listPending(resourceIds) {
      return byStatus(resourceIds, ["queued", ...IN_FLIGHT_STATUSES]);
    },
    async listEvents(deploymentId, afterId = 0): Promise<DeploymentEvent[]> {
      const rows = await db
        .select()
        .from(deploymentEvents)
        .where(and(eq(deploymentEvents.deploymentId, deploymentId), gt(deploymentEvents.id, afterId)))
        .orderBy(asc(deploymentEvents.id))
        .limit(1000);
      return rows.map(row =>
        compact({
          id: row.id,
          deploymentId: row.deploymentId,
          at: row.at,
          type: row.type,
          fromStatus: opt(row.fromStatus) as DeploymentStatus | undefined,
          toStatus: opt(row.toStatus) as DeploymentStatus | undefined,
          data: opt(row.data),
        })
      );
    },
  };
}
