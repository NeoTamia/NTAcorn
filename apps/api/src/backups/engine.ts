import { createPreviewSeeder, encodeBackupKey, destinationOf, nextCronOccurrence } from "@neotamia/ntacorn-backup";
import {
  AcornError,
  DATABASE_PASSWORD_VARIABLE,
  DATABASE_URL_VARIABLE,
  LOCAL_SERVER_ID,
  POSTGRES_DATABASE,
  POSTGRES_PORT,
  POSTGRES_USER,
  backupObjectKey,
  isExecutableDatabase,
  type AgentBackupSubject,
  type AgentClient,
  type AgentRegistry,
  type BackupDestinationSettings,
  type BackupPolicy,
  type BackupRun,
  type BackupRunTrigger,
  type BackupTarget,
  type BackupTransfer,
  type DeploymentError,
  type DeploymentSpec,
  type PreviewSeeder,
  type Resource,
  type RuntimeContext,
  type SeedPolicy,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import { templateEnvironment } from "../control-plane/previews";
import type { Logger } from "../logger";

// The backups of the control plane (lot AD, M5-I, M5-K): a run backs up its policy's source on the
// node of the resource, through the agent of its server (`transferBackup`), then applies the
// policy's retention; a restore streams a run back into a volume or a database; the preview seeder
// restores a seed into a preview's database; a production deployment may back up first. The
// destination credentials, database passwords and the backup key reach the agent in memory only.

/** How long one transfer may take on the node. */
const TRANSFER_TIMEOUT_MS = 6 * 3_600_000;
/** A preview seed left `seeding` this long was abandoned by a stopped control plane. */
const SEED_STALE_MS = 30 * 60_000;
/** How long a preview seed waits for its database to run. */
const DATABASE_WAIT_MS = 10 * 60_000;

export type BackupRepositories = Pick<
  Repositories,
  | "backupDestinations"
  | "backupPolicies"
  | "backupRuns"
  | "seedPolicies"
  | "previewSeeds"
  | "previewPolicies"
  | "deployments"
  | "resources"
  | "environments"
  | "variables"
>;

export interface BackupEngineDependencies {
  repositories: BackupRepositories;
  agents: AgentRegistry;
  bus?: EventBus | undefined;
  log: Logger;
  /** ACORN_BACKUP_KEY_FILE. Absent: an encrypted backup or restore fails with BACKUP_FAILED. */
  backupKey?: Uint8Array | undefined;
  /** Wait between two looks at a preview database that is not running yet. Default 2 s. */
  pollMs?: number | undefined;
  /** How long a preview seed waits for its database. Default 10 min. */
  databaseWaitMs?: number | undefined;
}

export interface BackupEngine {
  /** Runs a queued run to its end: never throws, the outcome is on the run and on the bus. */
  execute(run: BackupRun, policy: BackupPolicy): Promise<BackupRun>;
  /** Starts a run of the policy and executes it. Null when one of the policy is in flight. */
  start(policy: BackupPolicy, trigger: BackupRunTrigger): Promise<{ run: BackupRun; done: Promise<BackupRun> } | null>;
  /** Restores a succeeded run into its resource (another volume with `volume`) or another resource. */
  restore(run: BackupRun, input: { resourceId?: string | undefined; volume?: string | undefined }): Promise<void>;
  /** The scheduler's tick: starts every due policy once per occurrence. Returns the runs started. */
  tick(now?: Date): Promise<BackupRun[]>;
  /** Before a deployment of a production resource: its `preDeploy` policies back up the running revision. */
  beforeDeploy(spec: DeploymentSpec, ctx: RuntimeContext): Promise<void>;
  /** Generates the password and connection URL of a postgres database, or moves the URL to its host. */
  ensureDatabaseCredentials(resourceId: string): Promise<void>;
  /** The `seed` step of the pipeline (M5-K). */
  seeder: PreviewSeeder;
  /** Waits for the runs started in the background (tests, shutdown). */
  idle(): Promise<void>;
}

const failure = (error: unknown, code: "BACKUP_FAILED" | "RESTORE_FAILED", message: string): DeploymentError =>
  error instanceof AcornError ? { code: error.code, message: error.message } : { code, message };

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 24 random bytes in base64url: no character a connection URL would have to escape. */
const generatePassword = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");

/** The connection URL of a postgres resource, on the network alias its bound resources reach it by. */
export function databaseUrl(input: { password: string; slug: string; environment: string }): string {
  return `postgres://${POSTGRES_USER}:${encodeURIComponent(input.password)}@${input.slug}.${input.environment}:${POSTGRES_PORT}/${POSTGRES_DATABASE}`;
}

export function createBackupEngine(dependencies: BackupEngineDependencies): BackupEngine {
  const { repositories, agents, bus, log } = dependencies;
  const pollMs = dependencies.pollMs ?? 2000;
  const databaseWaitMs = dependencies.databaseWaitMs ?? DATABASE_WAIT_MS;
  const pending = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise)).catch(() => undefined);
    return promise;
  };

  async function resourceOf(resourceId: string): Promise<Resource> {
    const resource = await repositories.resources.findById(resourceId);
    if (!resource) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
    return resource;
  }

  async function lineage(resource: Resource) {
    const environment = await repositories.environments.findById(resource.environmentId);
    if (!environment) throw new AcornError("ENVIRONMENT_NOT_FOUND", `Environment ${resource.environmentId} not found`);
    return environment;
  }

  /** The spec the resource runs: its active deployment, else the one a recreate is replacing. */
  async function runningSpec(resourceId: string, code: "BACKUP_FAILED" | "RESTORE_FAILED"): Promise<DeploymentSpec> {
    const current = await repositories.deployments.findCurrent(resourceId);
    if (!current?.spec) throw new AcornError(code, "The resource has no running deployment to read or restore");
    return current.spec;
  }

  async function passwordOf(resource: Resource): Promise<string | undefined> {
    const variables = await repositories.variables.resolve({
      environmentId: resource.environmentId,
      resourceId: resource.id,
    });
    return variables.find(entry => entry.level === "resource" && entry.key === DATABASE_PASSWORD_VARIABLE)?.value;
  }

  async function subjectOf(
    resource: Resource,
    target: BackupTarget,
    code: "BACKUP_FAILED" | "RESTORE_FAILED"
  ): Promise<AgentBackupSubject> {
    const spec = await runningSpec(resource.id, code);
    if (target.kind !== "postgres") return { spec, target };
    const password = await passwordOf(resource);
    if (!password) throw new AcornError(code, `The database has no ${DATABASE_PASSWORD_VARIABLE} variable`);
    return { spec, target, password };
  }

  async function agentOf(environmentId: string): Promise<AgentClient & Required<Pick<AgentClient, "transferBackup">>> {
    const agent = await agents.forEnvironment(environmentId);
    if (!agent.transferBackup) throw new AcornError("UNSUPPORTED", "The agent of this server does not run backups");
    return agent as AgentClient & Required<Pick<AgentClient, "transferBackup">>;
  }

  async function settingsOf(destinationId: string): Promise<BackupDestinationSettings> {
    const settings = await repositories.backupDestinations.settings(destinationId);
    if (!settings) throw new AcornError("NOT_FOUND", "Backup destination not found");
    return settings;
  }

  function encryptionKey(encrypted: boolean, code: "BACKUP_FAILED" | "RESTORE_FAILED"): string | undefined {
    if (!encrypted) return undefined;
    if (!dependencies.backupKey)
      throw new AcornError(code, "Encrypted backups need the backup key (ACORN_BACKUP_KEY_FILE)");
    return encodeBackupKey(dependencies.backupKey);
  }

  /** The transfer's events stay on the node's operation journal: the API log gets named events only. */
  const transferContext = (signal: AbortSignal) => ({ signal, emit: () => undefined });

  /**
   * Deletes the objects of runs past the retention, then the runs. A local destination is a folder
   * of the node: the control plane only reaches it for resources of the local server.
   */
  async function applyRetention(policy: BackupPolicy, serverId: string): Promise<void> {
    const beyond = await repositories.backupRuns.beyondRetention(policy.id, new Date());
    if (beyond.length === 0) return;
    const settings = await settingsOf(policy.destinationId);
    if (settings.kind === "local" && serverId !== LOCAL_SERVER_ID) {
      log("warn", "backup.retention_skipped", { policyId: policy.id, count: beyond.length });
      return;
    }
    const destination = destinationOf(settings);
    for (const run of beyond) {
      // oxlint-disable-next-line no-await-in-loop -- one object after the other
      if (run.key) await destination.delete(run.key);
      // oxlint-disable-next-line no-await-in-loop -- the run goes once its object is gone
      await repositories.backupRuns.remove(run.id);
    }
    log("info", "backup.retention_applied", { policyId: policy.id, removed: beyond.length });
  }

  async function execute(run: BackupRun, policy: BackupPolicy): Promise<BackupRun> {
    const started = Date.now();
    const resource = await resourceOf(policy.resourceId).catch(() => undefined);
    const environment = resource ? await lineage(resource).catch(() => undefined) : undefined;
    const ref = {
      projectId: environment?.projectId ?? "",
      environmentId: environment?.id ?? "",
      resourceId: policy.resourceId,
    };
    const fields = { runId: run.id, policyId: policy.id, resourceId: policy.resourceId, trigger: run.trigger };
    try {
      if (!resource || !environment) throw new AcornError("RESOURCE_NOT_FOUND", "The resource of the policy is gone");
      await repositories.backupRuns.update(run.id, { status: "running" });
      const settings = await settingsOf(policy.destinationId);
      const key = backupObjectKey({
        prefix: settings.kind === "s3" ? settings.prefix : undefined,
        resourceId: resource.id,
        policyId: policy.id,
        runId: run.id,
        source: policy.source.kind,
        encrypted: run.encrypted,
      });
      const transfer: BackupTransfer = {
        from: { kind: "source", subject: await subjectOf(resource, policy.source, "BACKUP_FAILED") },
        to: { kind: "object", object: { destination: settings, key } },
        ...(run.encrypted ? { encryptionKey: encryptionKey(true, "BACKUP_FAILED") } : {}),
      };
      const agent = await agentOf(environment.id);
      log("info", "backup.started", fields);
      const { sizeBytes } = await agent.transferBackup(
        `${run.id}:backup`,
        transfer,
        transferContext(AbortSignal.timeout(TRANSFER_TIMEOUT_MS))
      );
      const done = await repositories.backupRuns.update(run.id, {
        status: "succeeded",
        key,
        sizeBytes,
        durationMs: Date.now() - started,
      });
      log("info", "backup.succeeded", { ...fields, sizeBytes, durationMs: done.durationMs ?? 0 });
      await bus?.emit("backup.succeeded", { ...ref, policyId: policy.id, runId: run.id, sizeBytes });
      await applyRetention(policy, environment.serverId ?? LOCAL_SERVER_ID).catch(error =>
        log("warn", "backup.retention_failed", {
          policyId: policy.id,
          errorCode: error instanceof AcornError ? error.code : "INTERNAL_ERROR",
        })
      );
      return done;
    } catch (error) {
      const stored = failure(error, "BACKUP_FAILED", "The backup failed");
      log("warn", "backup.failed", { ...fields, errorCode: stored.code });
      const failed = await repositories.backupRuns
        .update(run.id, { status: "failed", durationMs: Date.now() - started, error: stored })
        .catch(() => ({ ...run, status: "failed" as const, error: stored }));
      // Lot AC notifies `backup.failed` (M5-H).
      await bus?.emit("backup.failed", { ...ref, policyId: policy.id, runId: run.id, errorCode: stored.code });
      return failed;
    }
  }

  async function start(policy: BackupPolicy, trigger: BackupRunTrigger) {
    const run = await repositories.backupRuns.start({
      policyId: policy.id,
      resourceId: policy.resourceId,
      trigger,
      encrypted: policy.encrypt,
    });
    if (!run) return null;
    return { run, done: track(execute(run, policy)) };
  }

  async function restore(run: BackupRun, input: { resourceId?: string | undefined; volume?: string | undefined }) {
    const policy = await repositories.backupPolicies.findById(run.policyId);
    if (!policy) throw new AcornError("NOT_FOUND", "The policy of this run is gone");
    if (run.status !== "succeeded" || !run.key)
      throw new AcornError("CONFIG_CONFLICT", "Only a succeeded backup can be restored");
    const resource = await resourceOf(input.resourceId ?? run.resourceId);
    const environment = await lineage(resource);
    const target: BackupTarget =
      policy.source.kind === "volume"
        ? { kind: "volume", volume: input.volume ?? policy.source.volume }
        : policy.source;
    if (target.kind === "postgres" && input.volume !== undefined)
      throw new AcornError("VALIDATION_ERROR", "A database backup restores into a database, not a volume");
    if (target.kind === "postgres" && !isExecutableDatabase(resource.spec))
      throw new AcornError("VALIDATION_ERROR", "A database backup restores into a postgres database resource");
    const settings = await settingsOf(policy.destinationId);
    if (settings.kind === "local" && resource.id !== run.resourceId) {
      // A local destination is a folder of the node the backup ran on.
      const origin = await lineage(await resourceOf(run.resourceId));
      if ((origin.serverId ?? LOCAL_SERVER_ID) !== (environment.serverId ?? LOCAL_SERVER_ID))
        throw new AcornError("CONFIG_CONFLICT", "A local backup restores on the server it was taken on");
    }
    const transfer: BackupTransfer = {
      from: { kind: "object", object: { destination: settings, key: run.key } },
      to: { kind: "source", subject: await subjectOf(resource, target, "RESTORE_FAILED") },
      ...(run.encrypted ? { encryptionKey: encryptionKey(true, "RESTORE_FAILED") } : {}),
    };
    const agent = await agentOf(environment.id);
    const ref = { projectId: environment.projectId, environmentId: environment.id, resourceId: resource.id };
    const fields = { runId: run.id, resourceId: resource.id };
    track(
      (async () => {
        try {
          log("info", "restore.started", fields);
          await agent.transferBackup(
            `${run.id}:restore:${Bun.randomUUIDv7()}`,
            transfer,
            transferContext(AbortSignal.timeout(TRANSFER_TIMEOUT_MS))
          );
          log("info", "restore.succeeded", fields);
          await bus?.emit("restore.succeeded", { ...ref, runId: run.id });
        } catch (error) {
          const stored = failure(error, "RESTORE_FAILED", "The restore failed");
          log("warn", "restore.failed", { ...fields, errorCode: stored.code });
          await bus?.emit("restore.failed", { ...ref, runId: run.id, errorCode: stored.code });
        }
      })()
    );
  }

  async function tick(now = new Date()): Promise<BackupRun[]> {
    const started: BackupRun[] = [];
    for (const policy of await repositories.backupPolicies.due(now, 50)) {
      if (!policy.nextRunAt) continue;
      let nextRunAt: Date;
      try {
        nextRunAt = nextCronOccurrence(policy.schedule, now);
      } catch {
        log("warn", "backup.schedule_invalid", { policyId: policy.id });
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- one compare-and-set per policy
      const claimed = await repositories.backupPolicies.scheduled(policy.id, {
        lastRunAt: now,
        nextRunAt,
        previous: policy.nextRunAt,
      });
      if (!claimed) continue;
      // oxlint-disable-next-line no-await-in-loop -- runs start one after the other
      const running = await start(policy, "schedule");
      if (running) started.push(running.run);
      else log("info", "backup.skipped_in_flight", { policyId: policy.id });
    }
    return started;
  }

  async function beforeDeploy(spec: DeploymentSpec, ctx: RuntimeContext): Promise<void> {
    if (spec.environment.kind !== "permanent" || spec.environment.slug !== "production") return;
    const policies = await repositories.backupPolicies.preDeploy(spec.resource.id);
    if (policies.length === 0) return;
    // A first deployment has nothing to back up yet.
    const current = await repositories.deployments.findCurrent(spec.resource.id);
    if (!current?.spec || current.id === spec.deploymentId) return;
    for (const policy of policies) {
      ctx.emit({ type: "step", message: "Backing up before the deployment", data: { step: "backup" } });
      // oxlint-disable-next-line no-await-in-loop -- one backup after the other, before the apply
      const running = await start(policy, "pre_deploy");
      if (!running) throw new AcornError("BACKUP_FAILED", "A backup of this resource is already running");
      // oxlint-disable-next-line no-await-in-loop -- the deployment waits for its backup
      const run = await running.done;
      if (run.status !== "succeeded")
        throw new AcornError("BACKUP_FAILED", "The backup before the deployment failed", { runId: run.id });
    }
  }

  async function ensureDatabaseCredentials(resourceId: string): Promise<void> {
    const resource = await resourceOf(resourceId);
    if (!isExecutableDatabase(resource.spec)) return;
    const environment = await lineage(resource);
    const scope = { environmentId: environment.id, resourceId: resource.id };
    const password = (await passwordOf(resource)) ?? generatePassword();
    const url = databaseUrl({ password, slug: resource.slug, environment: environment.slug });
    const stored = await repositories.variables.resolve(scope);
    const current = stored.find(entry => entry.level === "resource" && entry.key === DATABASE_URL_VARIABLE);
    const hasPassword = stored.some(entry => entry.level === "resource" && entry.key === DATABASE_PASSWORD_VARIABLE);
    if (hasPassword && current?.value === url) return;
    // Every other variable of the resource is kept: secrets without their value keep the stored one.
    const others = (await repositories.variables.list(scope)).filter(
      entry => entry.key !== DATABASE_PASSWORD_VARIABLE && entry.key !== DATABASE_URL_VARIABLE
    );
    await repositories.variables.replace(scope, [
      ...others.map(entry =>
        entry.isSecret
          ? {
              key: entry.key,
              isSecret: true,
              ...(entry.secretRef ? { secretRef: entry.secretRef } : {}),
              ...(entry.mountPath ? { mountPath: entry.mountPath } : {}),
            }
          : { key: entry.key, value: entry.value, isSecret: false }
      ),
      { key: DATABASE_PASSWORD_VARIABLE, value: password, isSecret: true },
      { key: DATABASE_URL_VARIABLE, value: url, isSecret: true },
    ]);
    log("info", "database.credentials_set", { resourceId: resource.id, generated: !hasPassword });
  }

  /** The preview's database, once it runs: the seed restores into it. */
  async function previewDatabase(environmentId: string, slug: string, signal: AbortSignal): Promise<Resource> {
    const deadline = Date.now() + databaseWaitMs;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- looks until the database runs
      const resource = (await repositories.resources.listByEnvironment(environmentId)).find(
        entry => entry.slug === slug
      );
      if (!resource) throw new AcornError("RESTORE_FAILED", `The preview has no database ${slug} to seed`);
      // oxlint-disable-next-line no-await-in-loop -- looks until the database runs
      if (resource.status === "running" && (await repositories.deployments.findActive(resource.id))) return resource;
      if (Date.now() >= deadline) throw new AcornError("RESTORE_FAILED", `The preview database ${slug} did not start`);
      // oxlint-disable-next-line no-await-in-loop -- one look every pollMs
      await sleep(pollMs, signal);
    }
  }

  async function seed(policy: SeedPolicy, spec: DeploymentSpec, signal: AbortSignal): Promise<void> {
    const database = await previewDatabase(spec.environment.id, policy.resourceSlug, signal);
    const into = await subjectOf(database, { kind: "postgres" }, "RESTORE_FAILED");
    let transfer: BackupTransfer;
    if (policy.source.kind === "prod-snapshot") {
      const template = policy.source.resourceId
        ? await resourceOf(policy.source.resourceId)
        : await (async () => {
            const environment = await templateEnvironment(repositories, spec.project.id);
            const found = environment
              ? (await repositories.resources.listByEnvironment(environment.id)).find(
                  entry => entry.slug === policy.resourceSlug
                )
              : undefined;
            if (!found) throw new AcornError("RESTORE_FAILED", "The template environment has no database to dump");
            return found;
          })();
      if (!isExecutableDatabase(template.spec))
        throw new AcornError("RESTORE_FAILED", "The seed source is not a postgres database");
      const [templateEnv, previewEnv] = await Promise.all([lineage(template), lineage(database)]);
      if ((templateEnv.serverId ?? LOCAL_SERVER_ID) !== (previewEnv.serverId ?? LOCAL_SERVER_ID))
        throw new AcornError("RESTORE_FAILED", "A snapshot seed needs the template database on the preview's server");
      transfer = {
        from: { kind: "source", subject: await subjectOf(template, { kind: "postgres" }, "RESTORE_FAILED") },
        to: { kind: "source", subject: into },
      };
    } else {
      const run = policy.source.runId
        ? await repositories.backupRuns.findById(policy.source.runId)
        : policy.source.policyId
          ? (await repositories.backupRuns.list(policy.source.policyId)).find(entry => entry.status === "succeeded")
          : undefined;
      if (!run || run.status !== "succeeded" || !run.key)
        throw new AcornError("RESTORE_FAILED", "The seed has no succeeded backup to restore");
      const backup = await repositories.backupPolicies.findById(run.policyId);
      if (backup?.source.kind !== "postgres")
        throw new AcornError("RESTORE_FAILED", "The seed backup is not a database backup");
      // A seed only restores the project's own backups (security review), also for a policy stored
      // before putSeedPolicy checked it.
      if ((await lineage(await resourceOf(backup.resourceId))).projectId !== spec.project.id)
        throw new AcornError("RESTORE_FAILED", "The seed backup belongs to another project");
      transfer = {
        from: { kind: "object", object: { destination: await settingsOf(backup.destinationId), key: run.key } },
        to: { kind: "source", subject: into },
        ...(run.encrypted ? { encryptionKey: encryptionKey(true, "RESTORE_FAILED") } : {}),
      };
    }
    const agent = await agentOf(spec.environment.id);
    await agent.transferBackup(`${spec.deploymentId}:seed`, transfer, transferContext(signal));
  }

  const seeder = createPreviewSeeder({
    policyFor: projectId => repositories.seedPolicies.get(projectId),
    claim: environmentId => repositories.previewSeeds.claim(environmentId, SEED_STALE_MS),
    release: (environmentId, outcome) => repositories.previewSeeds.release(environmentId, outcome),
    restore: ({ policy, spec }, ctx) => seed(policy, spec, ctx.signal),
    pollMs,
  });

  return {
    execute,
    start,
    restore,
    tick,
    beforeDeploy,
    ensureDatabaseCredentials,
    seeder,
    async idle() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
  };
}
