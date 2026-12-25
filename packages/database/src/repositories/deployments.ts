import {
  AcornError,
  ArtifactSchema,
  DeploymentErrorSchema,
  DeploymentSourceRefSchema,
  DeploymentSpecSchema,
  EffectiveConfigSchema,
  IN_FLIGHT_STATUSES,
  canTransition,
  isTerminal,
  type Artifact,
  type DeploymentError,
  type DeploymentRecord,
  type DeploymentSpec,
  type DeploymentStatus,
  type DeploymentStore,
  type DeploymentTrigger,
  type EffectiveConfig,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { Database } from "../client";
import { isConstraintViolation } from "../errors";
import { fromJsonb, toJsonb } from "../json";
import { deploymentEvents, deployments, resources } from "../schema";

type Row = typeof deployments.$inferSelect;

const TABLE = "deployments";
const opt = <T>(value: T | null): T | undefined => value ?? undefined;

export function toRecord(row: Row): DeploymentRecord {
  const at = (column: string) => ({ table: TABLE, column, id: row.id });
  const sourceRef = fromJsonb(DeploymentSourceRefSchema, row.sourceRef, at("source_ref"));
  if (!sourceRef) throw new AcornError("INTERNAL_ERROR", `Deployment ${row.id} has no source_ref`);
  return {
    id: row.id,
    resourceId: row.resourceId,
    revision: row.revision,
    status: row.status as DeploymentStatus,
    trigger: row.trigger as DeploymentTrigger,
    triggeredBy: row.triggeredBy,
    sourceRef,
    artifact: fromJsonb(ArtifactSchema, row.artifact, at("artifact")),
    effectiveConfig: fromJsonb(EffectiveConfigSchema, row.effectiveConfig, at("effective_config")),
    spec: fromJsonb(DeploymentSpecSchema, row.spec, at("spec")),
    specHash: opt(row.specHash),
    rollbackOf: opt(row.rollbackOf),
    error: fromJsonb(DeploymentErrorSchema, row.error, at("error")),
    leaseOwner: opt(row.leaseOwner),
    leaseExpiresAt: opt(row.leaseExpiresAt),
    queuedAt: row.queuedAt,
    startedAt: opt(row.startedAt),
    activatedAt: opt(row.activatedAt),
    finishedAt: opt(row.finishedAt),
  };
}

const leaseUntil = (leaseMs: number) => sql`now() + ${`${Math.max(1, Math.round(leaseMs))} milliseconds`}::interval`;
const inFlight = [...IN_FLIGHT_STATUSES];

/**
 * DeploymentStore on PostgreSQL. The database enforces the invariants (I3, I4, I5, I6): this
 * repository maps their violations to stable outcomes instead of re-checking them in memory.
 */
export function createDeploymentStore(db: Database): DeploymentStore {
  async function writeOnce(
    deploymentId: string,
    column: "effectiveConfig" | "artifact" | "spec",
    values: Partial<Row>
  ): Promise<void> {
    const rows = await db
      .update(deployments)
      .set(values)
      .where(and(eq(deployments.id, deploymentId), isNull(deployments[column])))
      .returning({ id: deployments.id });
    if (rows.length > 0) return;
    const exists = await db.select({ id: deployments.id }).from(deployments).where(eq(deployments.id, deploymentId));
    if (exists.length === 0) throw new AcornError("DEPLOYMENT_NOT_FOUND", `Deployment ${deploymentId} not found`);
    throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `The ${column} of deployment ${deploymentId} is already written`);
  }

  return {
    async enqueue(input) {
      const sourceRef = toJsonb(DeploymentSourceRefSchema, input.sourceRef, "sourceRef");
      const artifact = input.artifact ? toJsonb(ArtifactSchema, input.artifact, "artifact") : null;
      return db.transaction(async tx => {
        // I5: the counter row lock serializes concurrent requests for the same resource.
        const [counter] = await tx
          .update(resources)
          .set({ lastRevision: sql`${resources.lastRevision} + 1` })
          .where(eq(resources.id, input.resourceId))
          .returning({ revision: resources.lastRevision });
        if (!counter) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${input.resourceId} not found`);
        const [row] = await tx
          .insert(deployments)
          .values({
            id: Bun.randomUUIDv7(),
            resourceId: input.resourceId,
            revision: counter.revision,
            trigger: input.trigger,
            triggeredBy: input.triggeredBy,
            sourceRef,
            artifact,
            rollbackOf: input.rollbackOf ?? null,
          })
          .returning();
        if (!row) throw new AcornError("INTERNAL_ERROR", "Deployment insert returned no row");
        return toRecord(row);
      });
    },

    async get(deploymentId) {
      const [row] = await db.select().from(deployments).where(eq(deployments.id, deploymentId)).limit(1);
      return row ? toRecord(row) : null;
    },

    async listQueued(limit) {
      const rows = await db
        .select()
        .from(deployments)
        .where(eq(deployments.status, "queued"))
        .orderBy(asc(deployments.queuedAt), asc(deployments.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async claim(deploymentId, owner, leaseMs) {
      try {
        // Requests of one resource run in revision order: an older queued one goes first (I4).
        const rows = await db
          .update(deployments)
          .set({ status: "preparing", leaseOwner: owner, leaseExpiresAt: leaseUntil(leaseMs), startedAt: sql`now()` })
          .where(
            and(
              eq(deployments.id, deploymentId),
              eq(deployments.status, "queued"),
              sql`not exists (select 1 from ${deployments} as older where older.resource_id = ${deployments.resourceId}
                and older.status = 'queued' and older.revision < ${deployments.revision})`
            )
          )
          .returning();
        return rows[0] ? toRecord(rows[0]) : null;
      } catch (error) {
        // Another deployment of the resource is in flight.
        if (isConstraintViolation(error, "deployments_one_in_flight_per_resource")) return null;
        throw error;
      }
    },

    async renewLease(deploymentId, owner, leaseMs) {
      const rows = await db
        .update(deployments)
        .set({ leaseExpiresAt: leaseUntil(leaseMs) })
        .where(
          and(
            eq(deployments.id, deploymentId),
            eq(deployments.leaseOwner, owner),
            inArray(deployments.status, inFlight),
            sql`${deployments.leaseExpiresAt} > now()`
          )
        )
        .returning({ id: deployments.id });
      return rows.length > 0;
    },

    async transition(deploymentId, from, to, patch) {
      if (!canTransition(from, to))
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `Transition ${from} -> ${to} is not allowed`);
      if (to === "active") throw new AcornError("INTERNAL_ERROR", "Use activate() to make a deployment active (I3)");
      const error: DeploymentError | null = patch?.error ? toJsonb(DeploymentErrorSchema, patch.error, "error") : null;
      const terminal = isTerminal(to);
      const rows = await db
        .update(deployments)
        .set({
          status: to,
          ...(error ? { error } : {}),
          ...(terminal ? { finishedAt: sql`now()`, leaseOwner: null, leaseExpiresAt: null } : {}),
        })
        .where(and(eq(deployments.id, deploymentId), eq(deployments.status, from)))
        .returning();
      if (!rows[0])
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `Deployment ${deploymentId} is no longer ${from}`, {
          deploymentId,
          from,
          to,
        });
      return toRecord(rows[0]);
    },

    async writeEffectiveConfig(deploymentId, config: EffectiveConfig) {
      await writeOnce(deploymentId, "effectiveConfig", {
        effectiveConfig: toJsonb(EffectiveConfigSchema, config, "effectiveConfig"),
      });
    },

    async writeArtifact(deploymentId, artifact: Artifact) {
      await writeOnce(deploymentId, "artifact", { artifact: toJsonb(ArtifactSchema, artifact, "artifact") });
    },

    async writeSnapshot(deploymentId, snapshot: { spec: DeploymentSpec; specHash: string }) {
      await writeOnce(deploymentId, "spec", {
        spec: toJsonb(DeploymentSpecSchema, snapshot.spec, "spec"),
        specHash: snapshot.specHash,
      });
    },

    async supersedeActive(resourceId, except) {
      const rows = await db
        .update(deployments)
        .set({ status: "superseded", finishedAt: sql`now()` })
        .where(
          and(eq(deployments.resourceId, resourceId), eq(deployments.status, "active"), ne(deployments.id, except))
        )
        .returning({ id: deployments.id });
      return rows[0]?.id ?? null;
    },

    async activate(deploymentId) {
      return db.transaction(async tx => {
        const [target] = await tx
          .select({ resourceId: deployments.resourceId, status: deployments.status })
          .from(deployments)
          .where(eq(deployments.id, deploymentId))
          .for("update");
        if (!target) throw new AcornError("DEPLOYMENT_NOT_FOUND", `Deployment ${deploymentId} not found`);
        if (target.status !== "verifying")
          throw new AcornError(
            "DEPLOYMENT_STATE_CONFLICT",
            `Deployment ${deploymentId} is ${target.status}, not verifying`
          );
        const superseded = await tx
          .update(deployments)
          .set({ status: "superseded", finishedAt: sql`now()` })
          .where(
            and(
              eq(deployments.resourceId, target.resourceId),
              eq(deployments.status, "active"),
              ne(deployments.id, deploymentId)
            )
          )
          .returning({ id: deployments.id });
        await tx
          .update(deployments)
          .set({ status: "active", activatedAt: sql`now()`, leaseOwner: null, leaseExpiresAt: null })
          .where(eq(deployments.id, deploymentId));
        return { superseded: superseded[0]?.id ?? null };
      });
    },

    async failExpiredLeases(now = new Date()) {
      const error: DeploymentError = {
        code: "INTERRUPTED",
        message: "The worker running this deployment stopped before it finished",
      };
      const rows = await db
        .update(deployments)
        .set({ status: "failed", error, finishedAt: sql`now()`, leaseOwner: null, leaseExpiresAt: null })
        .where(and(inArray(deployments.status, inFlight), lt(deployments.leaseExpiresAt, now)))
        .returning();
      return rows.map(toRecord);
    },

    async appendEvent(deploymentId, event) {
      await db.insert(deploymentEvents).values({
        deploymentId,
        type: event.type,
        fromStatus: event.fromStatus ?? null,
        toStatus: event.toStatus ?? null,
        data: event.data ?? null,
      });
    },
  };
}
