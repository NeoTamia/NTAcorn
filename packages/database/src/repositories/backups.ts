import {
  AcornError,
  BackupDestinationSettingsSchema,
  parseDuration,
  type BackupDestinationConfig,
  type BackupDestinationSettings,
  type BackupPolicy,
  type BackupRun,
  type BackupRunStatus,
  type BackupRunTrigger,
  type CreateBackupDestination,
  type CreateBackupPolicy,
  type DeploymentError,
  type PutSeedPolicy,
  type SeedPolicy,
  type UpdateBackupDestination,
  type UpdateBackupPolicy,
} from "@neotamia/ntacorn-contracts";
import { and, asc, desc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { backupDestinations, backupPolicies, backupRuns, previewPolicies, previewSeeds, seedPolicies } from "../schema";
import { productionSecretContext, type SecretCipher } from "./cipher";
import { constraintName, isConstraintViolation } from "../errors";
import { compact, guarded, opt, rethrowConstraint } from "./support";

// Repositories of lot AD (spec M5 3.2, M5-I, M5-K): backup destinations (settings encrypted with the
// instance key), policies and their schedule, runs and their retention, the seed of preview
// policies and the seed state of each preview environment.

export interface BackupDestinationRepository {
  list(orgId: string): Promise<BackupDestinationConfig[]>;
  findById(destinationId: string): Promise<BackupDestinationConfig | null>;
  /** SLUG_TAKEN when the organization already has a destination of that name. */
  create(orgId: string, input: CreateBackupDestination & { location: string }): Promise<BackupDestinationConfig>;
  update(
    destinationId: string,
    input: UpdateBackupDestination & { location?: string | undefined }
  ): Promise<BackupDestinationConfig>;
  /** CONFIG_CONFLICT while a policy uses it (RESTRICT). */
  remove(destinationId: string): Promise<void>;
  /** Decrypted settings, for the transfers only: never returned, never logged. */
  settings(destinationId: string): Promise<BackupDestinationSettings | null>;
}

export interface BackupPolicyRepository {
  listForResource(resourceId: string): Promise<BackupPolicy[]>;
  findById(policyId: string): Promise<BackupPolicy | null>;
  create(resourceId: string, input: CreateBackupPolicy & { nextRunAt?: Date | undefined }): Promise<BackupPolicy>;
  /** `nextRunAt: null` unschedules the policy (disabled). */
  update(policyId: string, input: UpdateBackupPolicy & { nextRunAt?: Date | null | undefined }): Promise<BackupPolicy>;
  remove(policyId: string): Promise<void>;
  /** Enabled policies whose `nextRunAt` is past, oldest first. */
  due(now: Date, limit: number): Promise<BackupPolicy[]>;
  /**
   * Records a run's start and the next occurrence of the schedule, only while `nextRunAt` is still
   * `previous`: false when another scheduler took this occurrence.
   */
  scheduled(policyId: string, times: { lastRunAt: Date; nextRunAt: Date; previous: Date }): Promise<boolean>;
  /** Enabled policies of the resource that back up before a production deployment (M5-I). */
  preDeploy(resourceId: string): Promise<BackupPolicy[]>;
}

export interface BackupRunRepository {
  list(policyId: string, options?: { limit?: number | undefined }): Promise<BackupRun[]>;
  findById(runId: string): Promise<BackupRun | null>;
  /** A `queued` run; null when the policy already has one queued or running (one at a time). */
  start(input: {
    policyId: string;
    resourceId: string;
    trigger: BackupRunTrigger;
    encrypted: boolean;
  }): Promise<BackupRun | null>;
  /** `running` sets startedAt, `succeeded` and `failed` set finishedAt. */
  update(
    runId: string,
    patch: {
      status: BackupRunStatus;
      key?: string | undefined;
      sizeBytes?: number | undefined;
      durationMs?: number | undefined;
      error?: DeploymentError | undefined;
    }
  ): Promise<BackupRun>;
  /**
   * Succeeded runs of the policy beyond its retention, oldest first: those past the `count` most
   * recent, and those older than `maxAge`. The most recent succeeded run is always kept.
   */
  beyondRetention(policyId: string, now: Date): Promise<BackupRun[]>;
  remove(runId: string): Promise<void>;
  /** Runs left queued or running by a stopped control plane fail with INTERRUPTED. Returns them. */
  failInterrupted(): Promise<BackupRun[]>;
}

export interface SeedPolicyRepository {
  get(projectId: string): Promise<SeedPolicy | null>;
  /** Creates the project's preview policy with its defaults when it has none yet. */
  put(projectId: string, input: PutSeedPolicy): Promise<SeedPolicy>;
  remove(projectId: string): Promise<void>;
}

/** The seed state of preview environments (M5-K): one seed per preview, by its first application. */
export interface PreviewSeedRepository {
  /**
   * `claimed` when the caller takes the seed (none yet, a failed one, or one left `seeding` for
   * longer than `staleMs`), else the state another deployment holds.
   */
  claim(environmentId: string, staleMs: number): Promise<"claimed" | "seeding" | "seeded">;
  release(environmentId: string, outcome: "seeded" | "failed"): Promise<void>;
  status(environmentId: string): Promise<"seeding" | "seeded" | "failed" | null>;
}

type DestinationRow = typeof backupDestinations.$inferSelect;
type PolicyRow = typeof backupPolicies.$inferSelect;
type RunRow = typeof backupRuns.$inferSelect;
type SeedRow = typeof seedPolicies.$inferSelect;

const NO_KEY = "Backup destinations need an instance key (ACORN_SECRET_KEY_FILE)";
const settingsContext = (destinationId: string) =>
  productionSecretContext("backup_destinations", destinationId, "settings");

const toDestination = (row: DestinationRow): BackupDestinationConfig => ({
  id: row.id,
  orgId: row.orgId,
  kind: row.kind as BackupDestinationConfig["kind"],
  name: row.name,
  location: row.location,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const toPolicy = (row: PolicyRow): BackupPolicy =>
  compact({
    id: row.id,
    resourceId: row.resourceId,
    source: row.source,
    destinationId: row.destinationId,
    schedule: row.schedule,
    retention: row.retention,
    encrypt: row.encrypt,
    preDeploy: row.preDeploy,
    enabled: row.enabled,
    lastRunAt: opt(row.lastRunAt),
    nextRunAt: opt(row.nextRunAt),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

const toRun = (row: RunRow): BackupRun =>
  compact({
    id: row.id,
    policyId: row.policyId,
    resourceId: row.resourceId,
    status: row.status as BackupRunStatus,
    trigger: row.trigger as BackupRunTrigger,
    key: opt(row.key),
    sizeBytes: opt(row.sizeBytes),
    durationMs: opt(row.durationMs),
    encrypted: row.encrypted,
    error: opt(row.error),
    createdAt: row.createdAt,
    startedAt: opt(row.startedAt),
    finishedAt: opt(row.finishedAt),
  });

const toSeed = (row: SeedRow): SeedPolicy => ({
  projectId: row.projectId,
  resourceSlug: row.resourceSlug,
  source: row.source,
  enabled: row.enabled,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const DESTINATION_CONSTRAINTS = {
  backup_destinations_org_name_key: ["SLUG_TAKEN", "A backup destination of that name already exists"],
  backup_destinations_org_id_organizations_id_fkey: ["NOT_FOUND", "Organization not found"],
} as const satisfies Record<string, [string, string]>;

const POLICY_CONSTRAINTS = {
  backup_policies_resource_id_resources_id_fkey: ["RESOURCE_NOT_FOUND", "Resource not found"],
  backup_policies_destination_id_backup_destinations_id_fkey: ["NOT_FOUND", "Backup destination not found"],
} as const satisfies Record<string, [string, string]>;

export function createBackupDestinationRepository(
  db: Database,
  cipher: SecretCipher | undefined
): BackupDestinationRepository {
  const seal = (destinationId: string, settings: BackupDestinationSettings) => {
    if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
    return cipher.encrypt(JSON.stringify(settings), settingsContext(destinationId));
  };
  const findById = async (destinationId: string) => {
    const [row] = await db.select().from(backupDestinations).where(eq(backupDestinations.id, destinationId));
    return row ? toDestination(row) : null;
  };
  return {
    async list(orgId) {
      const rows = await db
        .select()
        .from(backupDestinations)
        .where(eq(backupDestinations.orgId, orgId))
        .orderBy(asc(backupDestinations.name));
      return rows.map(toDestination);
    },
    findById,
    async create(orgId, input) {
      const id = Bun.randomUUIDv7();
      const [row] = await guarded(DESTINATION_CONSTRAINTS, () =>
        db
          .insert(backupDestinations)
          .values({
            id,
            orgId,
            kind: input.settings.kind,
            name: input.name,
            location: input.location,
            settings: seal(id, input.settings),
          })
          .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "The backup destination was not created");
      return toDestination(row);
    },
    async update(destinationId, input) {
      const current = await findById(destinationId);
      if (!current) throw new AcornError("NOT_FOUND", "Backup destination not found");
      if (input.settings && input.settings.kind !== current.kind)
        throw new AcornError("VALIDATION_ERROR", "A destination keeps its kind: create another one");
      const [row] = await guarded(DESTINATION_CONSTRAINTS, () =>
        db
          .update(backupDestinations)
          .set({
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.location === undefined ? {} : { location: input.location }),
            ...(input.settings === undefined ? {} : { settings: seal(destinationId, input.settings) }),
            updatedAt: new Date(),
          })
          .where(eq(backupDestinations.id, destinationId))
          .returning()
      );
      if (!row) throw new AcornError("NOT_FOUND", "Backup destination not found");
      return toDestination(row);
    },
    async remove(destinationId) {
      await guarded(
        {
          backup_policies_destination_id_backup_destinations_id_fkey: [
            "CONFIG_CONFLICT",
            "Backup policies still use this destination",
          ],
        },
        () => db.delete(backupDestinations).where(eq(backupDestinations.id, destinationId))
      );
    },
    async settings(destinationId) {
      const [row] = await db
        .select({ settings: backupDestinations.settings })
        .from(backupDestinations)
        .where(eq(backupDestinations.id, destinationId));
      if (!row) return null;
      if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
      const value: unknown = JSON.parse(cipher.decrypt(row.settings, settingsContext(destinationId)));
      if (!Value.Check(BackupDestinationSettingsSchema, value))
        throw new AcornError("INTERNAL_ERROR", "The settings of a backup destination are invalid");
      return value;
    },
  };
}

export function createBackupPolicyRepository(db: Database): BackupPolicyRepository {
  const findById = async (policyId: string) => {
    const [row] = await db.select().from(backupPolicies).where(eq(backupPolicies.id, policyId));
    return row ? toPolicy(row) : null;
  };
  return {
    async listForResource(resourceId) {
      const rows = await db
        .select()
        .from(backupPolicies)
        .where(eq(backupPolicies.resourceId, resourceId))
        .orderBy(asc(backupPolicies.createdAt));
      return rows.map(toPolicy);
    },
    findById,
    async create(resourceId, input) {
      const [row] = await guarded(POLICY_CONSTRAINTS, () =>
        db
          .insert(backupPolicies)
          .values({
            id: Bun.randomUUIDv7(),
            resourceId,
            source: input.source,
            destinationId: input.destinationId,
            schedule: input.schedule,
            retention: input.retention,
            encrypt: input.encrypt ?? false,
            preDeploy: input.preDeploy ?? false,
            enabled: input.enabled ?? true,
            nextRunAt: input.nextRunAt ?? null,
          })
          .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "The backup policy was not created");
      return toPolicy(row);
    },
    async update(policyId, input) {
      const patch = Object.fromEntries(
        Object.entries({
          destinationId: input.destinationId,
          schedule: input.schedule,
          retention: input.retention,
          encrypt: input.encrypt,
          preDeploy: input.preDeploy,
          enabled: input.enabled,
          nextRunAt: input.nextRunAt,
        }).filter(([, value]) => value !== undefined)
      );
      const [row] = await guarded(POLICY_CONSTRAINTS, () =>
        db
          .update(backupPolicies)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(backupPolicies.id, policyId))
          .returning()
      );
      if (!row) throw new AcornError("NOT_FOUND", "Backup policy not found");
      return toPolicy(row);
    },
    async remove(policyId) {
      await db.delete(backupPolicies).where(eq(backupPolicies.id, policyId));
    },
    async due(now, limit) {
      const rows = await db
        .select()
        .from(backupPolicies)
        .where(and(eq(backupPolicies.enabled, true), lte(backupPolicies.nextRunAt, now)))
        .orderBy(asc(backupPolicies.nextRunAt))
        .limit(limit);
      return rows.map(toPolicy);
    },
    async scheduled(policyId, times) {
      const rows = await db
        .update(backupPolicies)
        .set({ lastRunAt: times.lastRunAt, nextRunAt: times.nextRunAt })
        .where(and(eq(backupPolicies.id, policyId), eq(backupPolicies.nextRunAt, times.previous)))
        .returning({ id: backupPolicies.id });
      return rows.length > 0;
    },
    async preDeploy(resourceId) {
      const rows = await db
        .select()
        .from(backupPolicies)
        .where(
          and(
            eq(backupPolicies.resourceId, resourceId),
            eq(backupPolicies.enabled, true),
            eq(backupPolicies.preDeploy, true)
          )
        )
        .orderBy(asc(backupPolicies.createdAt));
      return rows.map(toPolicy);
    },
  };
}

export function createBackupRunRepository(db: Database): BackupRunRepository {
  const findById = async (runId: string) => {
    const [row] = await db.select().from(backupRuns).where(eq(backupRuns.id, runId));
    return row ? toRun(row) : null;
  };
  return {
    async list(policyId, options = {}) {
      const rows = await db
        .select()
        .from(backupRuns)
        .where(eq(backupRuns.policyId, policyId))
        .orderBy(desc(backupRuns.createdAt), desc(backupRuns.id))
        .limit(options.limit ?? 100);
      return rows.map(toRun);
    },
    findById,
    async start(input) {
      try {
        const [row] = await db
          .insert(backupRuns)
          .values({
            id: Bun.randomUUIDv7(),
            policyId: input.policyId,
            resourceId: input.resourceId,
            trigger: input.trigger,
            encrypted: input.encrypted,
          })
          .returning();
        return row ? toRun(row) : null;
      } catch (error) {
        // One run of a policy at a time: the partial unique index refuses a second one.
        if (isConstraintViolation(error) && constraintName(error) === "backup_runs_one_in_flight_per_policy")
          return null;
        return rethrowConstraint(error, {
          backup_runs_policy_id_backup_policies_id_fkey: ["NOT_FOUND", "Backup policy not found"],
        });
      }
    },
    async update(runId, patch) {
      const now = new Date();
      const [row] = await db
        .update(backupRuns)
        .set({
          status: patch.status,
          ...(patch.key === undefined ? {} : { key: patch.key }),
          ...(patch.sizeBytes === undefined ? {} : { sizeBytes: patch.sizeBytes }),
          ...(patch.durationMs === undefined ? {} : { durationMs: patch.durationMs }),
          ...(patch.error === undefined ? {} : { error: patch.error }),
          ...(patch.status === "running" ? { startedAt: now } : {}),
          ...(patch.status === "succeeded" || patch.status === "failed" ? { finishedAt: now } : {}),
        })
        .where(eq(backupRuns.id, runId))
        .returning();
      if (!row) throw new AcornError("NOT_FOUND", "Backup run not found");
      return toRun(row);
    },
    async beyondRetention(policyId, now) {
      const [policy] = await db
        .select({ retention: backupPolicies.retention })
        .from(backupPolicies)
        .where(eq(backupPolicies.id, policyId));
      if (!policy) return [];
      const rows = await db
        .select()
        .from(backupRuns)
        .where(and(eq(backupRuns.policyId, policyId), eq(backupRuns.status, "succeeded")))
        .orderBy(desc(backupRuns.createdAt), desc(backupRuns.id));
      const { count, maxAge } = policy.retention;
      const oldest = maxAge === undefined ? undefined : now.getTime() - parseDuration(maxAge);
      return rows
        .filter(
          (row, index) =>
            index > 0 &&
            ((count !== undefined && index >= count) || (oldest !== undefined && row.createdAt.getTime() < oldest))
        )
        .toReversed()
        .map(toRun);
    },
    async remove(runId) {
      await db.delete(backupRuns).where(eq(backupRuns.id, runId));
    },
    async failInterrupted() {
      const rows = await db
        .update(backupRuns)
        .set({
          status: "failed",
          finishedAt: new Date(),
          error: { code: "INTERRUPTED", message: "The control plane stopped during the backup" },
        })
        .where(inArray(backupRuns.status, ["queued", "running"]))
        .returning();
      return rows.map(toRun);
    },
  };
}

export function createSeedPolicyRepository(db: Database): SeedPolicyRepository {
  return {
    async get(projectId) {
      const [row] = await db.select().from(seedPolicies).where(eq(seedPolicies.projectId, projectId));
      return row ? toSeed(row) : null;
    },
    async put(projectId, input) {
      const values = { resourceSlug: input.resourceSlug, source: input.source, enabled: input.enabled ?? true };
      const row = await guarded(
        { preview_policies_project_id_projects_id_fkey: ["PROJECT_NOT_FOUND", "Project not found"] },
        () =>
          db.transaction(async tx => {
            // A seed hangs off the preview policy, stored with its defaults until it is set.
            await tx.insert(previewPolicies).values({ projectId }).onConflictDoNothing();
            const [stored] = await tx
              .insert(seedPolicies)
              .values({ projectId, ...values })
              .onConflictDoUpdate({ target: seedPolicies.projectId, set: { ...values, updatedAt: new Date() } })
              .returning();
            return stored;
          })
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "The seed policy was not stored");
      return toSeed(row);
    },
    async remove(projectId) {
      await db.delete(seedPolicies).where(eq(seedPolicies.projectId, projectId));
    },
  };
}

export function createPreviewSeedRepository(db: Database): PreviewSeedRepository {
  return {
    async claim(environmentId, staleMs) {
      const stale = new Date(Date.now() - staleMs);
      const claimed = await db
        .insert(previewSeeds)
        .values({ environmentId, status: "seeding" })
        .onConflictDoUpdate({
          target: previewSeeds.environmentId,
          set: { status: "seeding", updatedAt: new Date() },
          setWhere: or(
            eq(previewSeeds.status, "failed"),
            and(eq(previewSeeds.status, "seeding"), lt(previewSeeds.updatedAt, stale))
          ),
        })
        .returning({ environmentId: previewSeeds.environmentId });
      if (claimed.length > 0) return "claimed";
      const [row] = await db
        .select({ status: previewSeeds.status })
        .from(previewSeeds)
        .where(eq(previewSeeds.environmentId, environmentId));
      return row?.status === "seeded" ? "seeded" : "seeding";
    },
    async release(environmentId, outcome) {
      await db
        .update(previewSeeds)
        .set({ status: outcome, updatedAt: sql`now()` })
        .where(eq(previewSeeds.environmentId, environmentId));
    },
    async status(environmentId) {
      const [row] = await db
        .select({ status: previewSeeds.status })
        .from(previewSeeds)
        .where(eq(previewSeeds.environmentId, environmentId));
      return (row?.status as "seeding" | "seeded" | "failed" | undefined) ?? null;
    },
  };
}

export function createBackupRepositories(db: Database, cipher: SecretCipher | undefined) {
  return {
    backupDestinations: createBackupDestinationRepository(db, cipher),
    backupPolicies: createBackupPolicyRepository(db),
    backupRuns: createBackupRunRepository(db),
    seedPolicies: createSeedPolicyRepository(db),
    previewSeeds: createPreviewSeedRepository(db),
  };
}
