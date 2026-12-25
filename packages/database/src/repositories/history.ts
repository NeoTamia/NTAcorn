import {
  DeploymentSpecSchema,
  IN_FLIGHT_STATUSES,
  type DeploymentEvent,
  type DeploymentRecord,
  type DeploymentSpec,
  type DeploymentStatus,
  type DesiredRuntimeState,
} from "@neotamia/ntacorn-contracts";
import { and, asc, desc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { deploymentEvents, deployments, environments, resources } from "../schema";
import type { DeploymentHistoryRepository, SkippedDeployment } from "./catalog";
import { toRecord } from "./deployments";
import { compact, opt } from "./support";

/** Networks the specs use, with the edge attached to those of an exposed service, sorted by name. */
function wantedNetworks(specs: DeploymentSpec[]): DesiredRuntimeState["networks"] {
  const edge = new Map<string, boolean>();
  for (const spec of specs) {
    const names = new Map(spec.networks.map(network => [network.key, network.name]));
    for (const name of names.values()) if (!edge.has(name)) edge.set(name, false);
    for (const service of spec.services)
      if (service.edge)
        for (const entry of service.networks) {
          const name = names.get(entry.key);
          if (name) edge.set(name, true);
        }
  }
  return [...edge]
    .map(([name, attached]) => ({ name, edge: attached }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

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
    async desiredRuntimeState(instanceId, { serverId } = {}) {
      const rows = await db
        .select({
          id: deployments.id,
          resourceId: deployments.resourceId,
          revision: deployments.revision,
          status: deployments.status,
          activatedAt: deployments.activatedAt,
          spec: deployments.spec,
        })
        .from(deployments)
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(
          and(
            or(
              inArray(deployments.status, ["active", "starting", "verifying"]),
              and(eq(deployments.status, "stopped"), eq(resources.status, "stopped"))
            ),
            serverId === undefined ? undefined : eq(environments.serverId, serverId)
          )
        )
        .orderBy(asc(deployments.resourceId), asc(deployments.revision));
      // Only the last stopped deployment of a stopped resource still has containers.
      const lastStopped = new Map<string, (typeof rows)[number]>();
      for (const row of rows) {
        const current = lastStopped.get(row.resourceId);
        if (row.status === "stopped" && (!current || (row.activatedAt ?? 0) > (current.activatedAt ?? 0)))
          lastStopped.set(row.resourceId, row);
      }
      const specs: DeploymentSpec[] = [];
      const skipped: SkippedDeployment[] = [];
      for (const row of rows) {
        if (row.status === "stopped" && lastStopped.get(row.resourceId) !== row) continue;
        if (row.spec === null) skipped.push({ deploymentId: row.id, reason: "missing_snapshot" });
        else if (!Value.Check(DeploymentSpecSchema, row.spec))
          skipped.push({ deploymentId: row.id, reason: "invalid_snapshot" });
        else if (row.spec.instanceId !== instanceId) skipped.push({ deploymentId: row.id, reason: "other_instance" });
        else specs.push(row.spec);
      }
      return {
        state: {
          instanceId,
          deployments: specs,
          networks: wantedNetworks(specs),
          ...(skipped.length > 0 ? { partial: true } : {}),
          ...(serverId === undefined ? {} : { serverId }),
        },
        skipped,
      };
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
