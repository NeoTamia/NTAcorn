import { nextCronOccurrence } from "@neotamia/ntacorn-backup/schedule";
import {
  AcornError,
  DEFAULT_ORGANIZATION_ID,
  isExecutableDatabase,
  validateCronExpression,
  type Authorizer,
  type BackupDestinationConfig,
  type BackupDestinationList,
  type BackupDestinationSettings,
  type BackupPolicy,
  type BackupPolicyList,
  type BackupRun,
  type BackupRunList,
  type CreateBackupDestination,
  type CreateBackupPolicy,
  type Principal,
  type PutSeedPolicy,
  type RestoreBackup,
  type SeedPolicy,
  type UpdateBackupDestination,
  type UpdateBackupPolicy,
} from "@neotamia/ntacorn-contracts";
import { createLookups, type ControlPlaneDependencies, type Lookups } from "../control-plane/types";
import { createBackupEngine, type BackupEngine } from "./engine";

// Backups, restores and preview seeds (lot AD, spec M5 3.2, M5-I, M5-K), on the backup and seed
// repositories and the engine of engine.ts: destinations of the organization, policies of a
// resource with their cron schedule and retention, runs started by hand, by the scheduler or before
// a production deployment, restores (audited by the route guard), the seed of the preview policy.

export interface BackupService {
  destinations(principal: Principal): Promise<BackupDestinationList>;
  destination(principal: Principal, destinationId: string): Promise<BackupDestinationConfig>;
  createDestination(principal: Principal, input: CreateBackupDestination): Promise<BackupDestinationConfig>;
  updateDestination(
    principal: Principal,
    destinationId: string,
    input: UpdateBackupDestination
  ): Promise<BackupDestinationConfig>;
  removeDestination(principal: Principal, destinationId: string): Promise<{ status: "accepted" }>;
  policies(resourceId: string): Promise<BackupPolicyList>;
  policy(policyId: string): Promise<BackupPolicy>;
  createPolicy(principal: Principal, resourceId: string, input: CreateBackupPolicy): Promise<BackupPolicy>;
  updatePolicy(principal: Principal, policyId: string, input: UpdateBackupPolicy): Promise<BackupPolicy>;
  removePolicy(principal: Principal, policyId: string): Promise<{ status: "accepted" }>;
  /** Queues a manual backup; CONFIG_CONFLICT while one of the policy is queued or running. */
  runNow(principal: Principal, policyId: string): Promise<BackupRun>;
  runs(policyId: string): Promise<BackupRunList>;
  run(runId: string): Promise<BackupRun>;
  restore(principal: Principal, runId: string, input: RestoreBackup): Promise<{ status: "accepted" }>;
  seedPolicy(projectId: string): Promise<SeedPolicy>;
  putSeedPolicy(principal: Principal, projectId: string, input: PutSeedPolicy): Promise<SeedPolicy>;
  removeSeedPolicy(principal: Principal, projectId: string): Promise<{ status: "accepted" }>;
  /** The engine the scheduler, the pipeline's seed step and the pre-deployment backup share. */
  readonly engine: BackupEngine;
}

const orgOf = (principal: Principal): string => principal.orgId ?? DEFAULT_ORGANIZATION_ID;
const ACCEPTED = { status: "accepted" } as const;

/** Where the objects go, without any credential: `s3://<bucket>/<prefix>` or the folder. */
export function locationOf(settings: BackupDestinationSettings): string {
  if (settings.kind === "local") return settings.path;
  const prefix = settings.prefix?.replace(/^\/+/, "") ?? "";
  return `s3://${settings.bucket}/${prefix}`;
}

function validSchedule(schedule: string): void {
  const issue = validateCronExpression(schedule)[0];
  if (issue) throw new AcornError("VALIDATION_ERROR", issue.message, { path: issue.path });
}

export interface BackupServiceOptions {
  /** Default: lookups on the dependencies' repositories. */
  find?: Lookups | undefined;
  /**
   * The guard's authorizer, for the target of a restore. Absent (tests of the service alone): only
   * the run's own resource may be restored into, as the guard checked it.
   */
  authorizer?: Authorizer | undefined;
  /** Default: an engine on the dependencies (tests give theirs). */
  engine?: BackupEngine | undefined;
}

export function createBackupService(
  dependencies: ControlPlaneDependencies,
  options: BackupServiceOptions = {}
): BackupService {
  const { repositories, log } = dependencies;
  const find = options.find ?? createLookups(repositories);
  const engine =
    options.engine ??
    createBackupEngine({
      repositories,
      agents: dependencies.agents,
      bus: dependencies.bus,
      log,
      backupKey: dependencies.backups?.key,
    });

  // A postgres database gets its password and connection URL when it is created, a preview copy
  // the URL of its own host (M5-J).
  dependencies.bus?.on("resource.created", async event => {
    if (event.type !== "database") return;
    await engine.ensureDatabaseCredentials(event.resourceId).catch(error =>
      log("warn", "database.credentials_failed", {
        resourceId: event.resourceId,
        errorCode: error instanceof AcornError ? error.code : "INTERNAL_ERROR",
      })
    );
  });

  async function destinationOfOrg(principal: Principal, destinationId: string): Promise<BackupDestinationConfig> {
    const found = await repositories.backupDestinations.findById(destinationId);
    if (!found || found.orgId !== orgOf(principal)) throw new AcornError("NOT_FOUND", "Backup destination not found");
    return found;
  }

  async function policyOf(policyId: string): Promise<BackupPolicy> {
    const found = await repositories.backupPolicies.findById(policyId);
    if (!found) throw new AcornError("NOT_FOUND", "Backup policy not found");
    return found;
  }

  /**
   * An `s3` seed restores a postgres backup of the project itself (security review): another
   * project's run or policy would copy its data into this project's previews.
   */
  async function ensureOwnBackup(projectId: string, source: { runId?: string; policyId?: string }): Promise<void> {
    const invalid = () =>
      new AcornError("VALIDATION_ERROR", "The seed must restore a postgres backup of the project", {
        path: source.runId ? "/source/runId" : "/source/policyId",
      });
    const run = source.runId ? await repositories.backupRuns.findById(source.runId) : undefined;
    if (source.runId && (!run || (source.policyId && run.policyId !== source.policyId))) throw invalid();
    const policyId = run?.policyId ?? source.policyId;
    const backup = policyId ? await repositories.backupPolicies.findById(policyId) : null;
    if (backup?.source.kind !== "postgres") throw invalid();
    const { project } = await find.lineage(await find.resource(backup.resourceId));
    if (project.id !== projectId) throw invalid();
  }

  /** The organization of a resource: its destinations are the only ones its policies may use. */
  async function orgOfResource(resourceId: string): Promise<string> {
    const { project } = await find.lineage(await find.resource(resourceId));
    return project.orgId ?? DEFAULT_ORGANIZATION_ID;
  }

  async function checkDestination(resourceId: string, destinationId: string): Promise<void> {
    const destination = await repositories.backupDestinations.findById(destinationId);
    if (!destination || destination.orgId !== (await orgOfResource(resourceId)))
      throw new AcornError("VALIDATION_ERROR", "The backup destination is not one of the resource's organization", {
        path: "/destinationId",
      });
  }

  const nextRun = (schedule: string, enabled: boolean): Date | undefined =>
    enabled ? nextCronOccurrence(schedule, new Date()) : undefined;

  return {
    engine,

    async destinations(principal) {
      return { items: await repositories.backupDestinations.list(orgOf(principal)) };
    },
    destination: (principal, destinationId) => destinationOfOrg(principal, destinationId),
    async createDestination(principal, input) {
      return repositories.backupDestinations.create(orgOf(principal), {
        ...input,
        location: locationOf(input.settings),
      });
    },
    async updateDestination(principal, destinationId, input) {
      await destinationOfOrg(principal, destinationId);
      return repositories.backupDestinations.update(destinationId, {
        ...input,
        ...(input.settings ? { location: locationOf(input.settings) } : {}),
      });
    },
    async removeDestination(principal, destinationId) {
      await destinationOfOrg(principal, destinationId);
      await repositories.backupDestinations.remove(destinationId);
      return ACCEPTED;
    },

    async policies(resourceId) {
      await find.resource(resourceId);
      return { items: await repositories.backupPolicies.listForResource(resourceId) };
    },
    policy: policyId => policyOf(policyId),
    async createPolicy(_principal, resourceId, input) {
      const resource = await find.resource(resourceId);
      validSchedule(input.schedule);
      if (input.source.kind === "postgres" && !isExecutableDatabase(resource.spec))
        throw new AcornError("VALIDATION_ERROR", "A postgres backup needs a postgres database resource", {
          path: "/source",
        });
      if (input.encrypt && !dependencies.backups?.key)
        throw new AcornError("UNSUPPORTED", "Encrypted backups need the backup key (ACORN_BACKUP_KEY_FILE)");
      await checkDestination(resourceId, input.destinationId);
      return repositories.backupPolicies.create(resourceId, {
        ...input,
        nextRunAt: nextRun(input.schedule, input.enabled ?? true),
      });
    },
    async updatePolicy(_principal, policyId, input) {
      const current = await policyOf(policyId);
      if (input.schedule !== undefined) validSchedule(input.schedule);
      if (input.encrypt && !dependencies.backups?.key)
        throw new AcornError("UNSUPPORTED", "Encrypted backups need the backup key (ACORN_BACKUP_KEY_FILE)");
      if (input.destinationId !== undefined) await checkDestination(current.resourceId, input.destinationId);
      const schedule = input.schedule ?? current.schedule;
      const enabled = input.enabled ?? current.enabled;
      const reschedule = input.schedule !== undefined || input.enabled !== undefined;
      return repositories.backupPolicies.update(policyId, {
        ...input,
        ...(reschedule ? { nextRunAt: nextRun(schedule, enabled) ?? null } : {}),
      });
    },
    async removePolicy(_principal, policyId) {
      await policyOf(policyId);
      await repositories.backupPolicies.remove(policyId);
      return ACCEPTED;
    },

    async runNow(_principal, policyId) {
      const policy = await policyOf(policyId);
      const started = await engine.start(policy, "manual");
      if (!started) throw new AcornError("CONFIG_CONFLICT", "A backup of this policy is already queued or running");
      return started.run;
    },
    async runs(policyId) {
      await policyOf(policyId);
      return { items: await repositories.backupRuns.list(policyId) };
    },
    async run(runId) {
      const found = await repositories.backupRuns.findById(runId);
      if (!found) throw new AcornError("NOT_FOUND", "Backup run not found");
      return found;
    },
    /**
     * The guard checked `manage` on the run's resource. The run must belong to the caller's
     * organization, and a restore into another resource needs `manage` on that one too: it
     * overwrites its data (NTA-118).
     */
    async restore(principal, runId, input) {
      const found = await repositories.backupRuns.findById(runId);
      if (!found || (await orgOfResource(found.resourceId).catch(() => null)) !== orgOf(principal))
        throw new AcornError("NOT_FOUND", "Backup run not found");
      if (input.resourceId !== undefined && input.resourceId !== found.resourceId) {
        const target = await find.resource(input.resourceId);
        if (!options.authorizer) throw new AcornError("FORBIDDEN", "Not allowed to restore into another resource");
        const { environment, project } = await find.lineage(target);
        options.authorizer.assert(principal, "manage", {
          type: "Resource",
          id: target.id,
          project: { id: project.id },
          environment: {
            id: environment.id,
            kind: environment.kind,
            ...(environment.serverId ? { serverId: environment.serverId } : {}),
          },
        });
      }
      await engine.restore(found, input);
      return ACCEPTED;
    },

    async seedPolicy(projectId) {
      await find.project(projectId);
      const found = await repositories.seedPolicies.get(projectId);
      if (!found) throw new AcornError("NOT_FOUND", "The preview policy has no seed");
      return found;
    },
    async putSeedPolicy(_principal, projectId, input) {
      await find.project(projectId);
      if (input.source.kind === "prod-snapshot" && input.source.resourceId) {
        const resource = await find.resource(input.source.resourceId);
        const { project } = await find.lineage(resource);
        if (project.id !== projectId || !isExecutableDatabase(resource.spec))
          throw new AcornError("VALIDATION_ERROR", "The snapshot source must be a postgres database of the project", {
            path: "/source/resourceId",
          });
      }
      if (input.source.kind === "s3") await ensureOwnBackup(projectId, input.source);
      return repositories.seedPolicies.put(projectId, input);
    },
    async removeSeedPolicy(_principal, projectId) {
      await find.project(projectId);
      await repositories.seedPolicies.remove(projectId);
      return ACCEPTED;
    },
  };
}
