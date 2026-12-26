import {
  AcornError,
  CANCELLABLE_STATUSES,
  DeploymentSpecSchema,
  RESOURCE_TYPES_EXECUTABLE,
  databaseImage,
  isExecutableDatabase,
  schemaIssues,
  secretRefsOf,
  validateDeploymentSpec,
  type AgentRegistry,
  type Artifact,
  type DeploymentContext,
  type DeploymentError,
  type DeploymentRecord,
  type DeploymentSpec,
  type DeploymentStatus,
  type DeploymentStore,
  type DeploymentSecretStore,
  type DeriveInput,
  type ErrorCode,
  type FetchedSource,
  type FrozenSecret,
  type GitCloneCredential,
  type GitSource,
  type Issue,
  type LogSink,
  type PaasBuild,
  type PaasConfigV1,
  type PipelineStep,
  type PreviewSeeder,
  type ResolveInput,
  type ResolveResult,
  type ResourceSpec,
  type ResourceStatus,
  type Result,
  type RuntimeEvent,
  type SecretProviderRegistry,
  type SecretRef,
  type SecretResolveContext,
  type SecretResolver,
  type SourceFetcher,
} from "@neotamia/ntacorn-contracts";
import { deriveDeploymentSpec, parsePaasYaml, resolveInheritance, specHash } from "@neotamia/ntacorn-project-config";
import { Value } from "typebox/value";
import type { EventBus } from "./bus";

// Deployment pipeline (spec 4.4): claim, fetch, resolve, build, snapshot, secrets, seed, apply,
// verify, activate. It drives ports only; the composition root (apps/api) provides the
// implementations.

/** The configuration engine of project-config, injectable so the pipeline is testable on its own. */
export interface ConfigEngine {
  parsePaasYaml(text: string): Result<PaasConfigV1, Issue[]>;
  resolve(input: ResolveInput): ResolveResult;
  derive(input: DeriveInput): DeploymentSpec;
  hash(spec: DeploymentSpec): string;
}

export const projectConfigEngine: ConfigEngine = {
  parsePaasYaml,
  resolve: resolveInheritance,
  derive: deriveDeploymentSpec,
  hash: specHash,
};

/** Reads and updates what the pipeline needs beyond the deployment row (implemented by the API). */
export interface DeploymentContextPort {
  load(resourceId: string): Promise<DeploymentContext>;
  /** Stored resource status, written by the pipeline only (spec 2.2). */
  setResourceStatus(resourceId: string, status: ResourceStatus): Promise<void>;
}

/** Files of a deployment under ACORN_STATE_DIR (implemented by the API). */
export interface WorkspacePort {
  /** Checkout directory of the deployment (builds/<deploymentId>). */
  workdir(deploymentId: string): string;
  /** paas.yaml at the root of a checkout, null when absent. */
  readPaasYaml(source: FetchedSource): Promise<string | null>;
  /** Build log (deployments/<deploymentId>/build.log). */
  buildLog(deploymentId: string): LogSink;
  /** Removes the checkout once the deployment ends. */
  cleanup(deploymentId: string): Promise<void>;
}

/**
 * Clone credentials of linked repositories (M3): the API implements it on
 * GitProvider.cloneCredential. The credential lives in memory for one deployment only.
 */
export interface GitCredentialPort {
  /**
   * Credential of `source.repositoryLinkId`, called only when the source names a link. Throws
   * REPOSITORY_NOT_ACCESSIBLE when the installation no longer reaches the repository.
   */
  forSource(source: GitSource, signal: AbortSignal): Promise<GitCloneCredential>;
}

/**
 * Secrets of the deployments (M5-A, M5-B): the provider of each SecretRef and the encrypted
 * snapshots. The API implements both (secret_providers, deployment_secret_snapshots).
 */
export interface PipelineSecrets {
  providers: SecretProviderRegistry;
  snapshots: DeploymentSecretStore;
}

export interface PipelineDependencies {
  store: DeploymentStore;
  context: DeploymentContextPort;
  /**
   * Agent of each environment's server (M2): the build and the deployment run on the node that
   * hosts the environment (M2-B, I24). The local server builds with the control plane builders.
   */
  agents: AgentRegistry;
  /** Clones on the control plane, to read paas.yaml before the build (M2-B). */
  fetcher: SourceFetcher;
  /** Without it, a source with a repository link is fetched without a credential. */
  credentials?: GitCredentialPort | undefined;
  workspace: WorkspacePort;
  config?: ConfigEngine | undefined;
  bus?: EventBus | undefined;
  /** Worker lease, renewed every third of its duration. Default 60 s. */
  leaseMs?: number | undefined;
  /**
   * M5: without it the `secrets` step is skipped and the agent gets no resolver, as in M1 (the
   * Docker runtime then refuses a spec with secrets).
   */
  secrets?: PipelineSecrets | undefined;
  /** M5-K: seeds preview databases (`seed` step). Without it previews start unseeded. */
  seeder?: PreviewSeeder | undefined;
  /**
   * NTA-115: whether a pull request deployment of the project already deployed a commit (its
   * approval, for a fork). A deployment that is not a pull request's may then fetch that commit
   * although no branch or tag holds it; without it, only pull request deployments may.
   */
  pullRequestCommits?: { deployed(projectId: string, commitSha: string): Promise<boolean> } | undefined;
}

export type PipelineOutcome =
  | { outcome: "not_claimed"; deploymentId: string }
  | { outcome: "active"; deploymentId: string; superseded: string | null }
  | { outcome: "failed"; deploymentId: string; error: DeploymentError }
  | { outcome: "cancelled"; deploymentId: string }
  /** The lease was lost: another worker or the recovery owns the deployment now. Nothing was written. */
  | { outcome: "lease_lost"; deploymentId: string };

export interface DeploymentPipeline {
  run(deploymentId: string, options: { owner: string; signal?: AbortSignal | undefined }): Promise<PipelineOutcome>;
  /** At worker start: in-flight deployments whose lease expired fail with INTERRUPTED. */
  recoverInterrupted(): Promise<DeploymentRecord[]>;
}

const STEP_ERRORS: Record<PipelineStep, ErrorCode> = {
  claim: "INTERNAL_ERROR",
  fetch: "SOURCE_FETCH_FAILED",
  resolve: "VALIDATION_ERROR",
  build: "BUILD_FAILED",
  snapshot: "VALIDATION_ERROR",
  secrets: "SECRET_PROVIDER_UNAVAILABLE",
  seed: "RESTORE_FAILED",
  apply: "RUNTIME_APPLY_FAILED",
  verify: "HEALTHCHECK_FAILED",
  activate: "INTERNAL_ERROR",
};

class LeaseLost extends Error {
  override readonly name = "LeaseLost";
}

/**
 * Error stored on a failed deployment. Only AcornError messages are kept: ports guarantee they are
 * safe, whereas arbitrary errors may carry tool output or credentials.
 */
export function toDeploymentError(error: unknown, step: PipelineStep): DeploymentError {
  if (error instanceof AcornError)
    return { code: error.code, message: error.message, step, ...(error.details ? { details: error.details } : {}) };
  return { code: STEP_ERRORS[step], message: `The ${step} step failed`, step };
}

/**
 * Commit a deployment was built from, as injected in its spec (ACORN_GIT_SHA). A rollback skips the
 * fetch step and takes it from the deployment it rolls back to.
 */
export function gitShaOf(spec: DeploymentSpec | undefined): string | undefined {
  for (const service of spec?.services ?? [])
    for (const entry of service.env) if (entry.name === "ACORN_GIT_SHA" && "value" in entry) return entry.value;
  return undefined;
}

/**
 * Build of a resource after the merge: image source, explicit build, paas.yaml, else ./Dockerfile.
 * A postgres database runs the official image of its version (M5-J).
 */
export function buildOf(spec: ResourceSpec, paas: PaasConfigV1 | undefined): PaasBuild {
  if (isExecutableDatabase(spec)) return { type: "image", image: databaseImage(spec) };
  if (!("source" in spec))
    throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Resources of type ${spec.type} have no source`);
  if (spec.source.kind === "image") return { type: "image", image: spec.source.image };
  return spec.source.build ?? paas?.build ?? { type: "dockerfile" };
}

function ensureExecutable(spec: ResourceSpec): void {
  if (!(RESOURCE_TYPES_EXECUTABLE as readonly string[]).includes(spec.type))
    throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Resources of type ${spec.type} cannot be deployed yet`);
  if (spec.type === "database" && !isExecutableDatabase(spec))
    throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Databases of engine ${spec.engine} cannot be deployed yet`);
}

const refKey = (ref: SecretRef): string => JSON.stringify([ref.provider, ref.key, ref.version ?? null]);
const sameRef = (a: SecretRef, b: SecretRef): boolean => refKey(a) === refKey(b);

/**
 * The values of every secret of the spec (M5-B). A rollback reuses the snapshot of the deployment
 * it rolls back to, for each key whose reference did not change; the other secrets are read from
 * their provider, grouped per provider, in one call each.
 */
export async function resolveDeploymentSecrets(
  spec: DeploymentSpec,
  options: {
    providers: SecretProviderRegistry;
    environmentId: string;
    signal: AbortSignal;
    reuse?: readonly FrozenSecret[] | null | undefined;
    /** The deployed resource and the variables its context loaded at the start (NTA-44). */
    resourceId?: string | undefined;
    variables?: SecretResolveContext["variables"];
  }
): Promise<FrozenSecret[]> {
  const needed = secretRefsOf(spec);
  const reusable = new Map((options.reuse ?? []).map(secret => [secret.key, secret]));
  const frozen = new Map<string, FrozenSecret>();
  const missing = new Map<string, { key: string; ref: SecretRef }[]>();
  for (const entry of needed) {
    const previous = reusable.get(entry.key);
    if (previous && sameRef(previous.ref, entry.ref)) frozen.set(entry.key, previous);
    else missing.set(entry.ref.provider, [...(missing.get(entry.ref.provider) ?? []), entry]);
  }
  const ctx: SecretResolveContext = {
    environmentId: options.environmentId,
    signal: options.signal,
    ...(options.resourceId === undefined ? {} : { resourceId: options.resourceId }),
    ...(options.variables === undefined ? {} : { variables: options.variables }),
  };
  for (const entries of missing.values()) {
    if (options.signal.aborted) throw options.signal.reason;
    const provider = await options.providers.forRef((entries[0] as { ref: SecretRef }).ref, ctx);
    const resolved = await provider.resolve(
      entries.map(entry => entry.ref),
      ctx
    );
    entries.forEach((entry, index) => {
      const secret = resolved[index];
      if (!secret || !sameRef(secret.ref, entry.ref))
        throw new AcornError("SECRET_NOT_FOUND", `Secret ${entry.key} was not resolved by its provider`, {
          key: entry.key,
          provider: entry.ref.provider,
        });
      frozen.set(entry.key, {
        key: entry.key,
        ref: entry.ref,
        value: secret.value,
        ...(secret.version === undefined ? {} : { version: secret.version }),
      });
    });
  }
  return needed.map(entry => frozen.get(entry.key) as FrozenSecret);
}

/** The agent's view of a frozen snapshot: a ref of the spec gives its value, any other is refused. */
export function frozenSecretResolver(secrets: readonly FrozenSecret[]): SecretResolver {
  const values = new Map(secrets.map(secret => [refKey(secret.ref), secret.value]));
  return {
    async resolve(ref) {
      const value = values.get(refKey(ref));
      if (value === undefined) throw new AcornError("SECRET_NOT_FOUND", "The secret is not part of the deployment");
      return value;
    },
  };
}

function ensureValidSpec(spec: DeploymentSpec): void {
  const issues = Value.Check(DeploymentSpecSchema, spec)
    ? validateDeploymentSpec(spec)
    : schemaIssues(DeploymentSpecSchema, spec);
  if (issues.length > 0)
    throw new AcornError(
      "VALIDATION_ERROR",
      `Invalid deployment spec at ${issues[0]?.path || "/"}: ${issues[0]?.message}`
    );
}

export function createDeploymentPipeline(dependencies: PipelineDependencies): DeploymentPipeline {
  const { store, context, agents, fetcher, credentials, workspace, bus, secrets, seeder } = dependencies;
  const config = dependencies.config ?? projectConfigEngine;
  const leaseMs = dependencies.leaseMs ?? 60_000;

  async function run(
    deploymentId: string,
    options: { owner: string; signal?: AbortSignal | undefined }
  ): Promise<PipelineOutcome> {
    const record = await store.claim(deploymentId, options.owner, leaseMs);
    if (!record) return { outcome: "not_claimed", deploymentId };

    const cancel = options.signal ?? new AbortController().signal;
    const lease = new AbortController();
    const renewal = setInterval(
      () => {
        store.renewLease(deploymentId, options.owner, leaseMs).then(
          renewed => {
            if (!renewed) lease.abort(new LeaseLost());
          },
          // A transient database error is retried at the next tick; the lease expires if it persists.
          () => undefined
        );
      },
      Math.max(1, Math.floor(leaseMs / 3))
    );
    const cancellable = AbortSignal.any([cancel, lease.signal]);

    // Mutated by the closures below, so TypeScript must not narrow it.
    let status = "preparing" as DeploymentStatus;
    let step: PipelineStep = "claim";
    let ctx: DeploymentContext | undefined;
    let events = Promise.resolve();

    const ref = () =>
      ctx && {
        projectId: ctx.project.id,
        environmentId: ctx.environment.id,
        resourceId: record.resourceId,
        deploymentId,
        revision: record.revision,
      };
    const guardLease = () => {
      if (lease.signal.aborted) throw new LeaseLost();
    };
    const statusChanged = async (from: DeploymentStatus, to: DeploymentStatus) => {
      await store.appendEvent(deploymentId, { type: "status_changed", fromStatus: from, toStatus: to });
      const base = ref();
      if (base) await bus?.emit("deployment.status_changed", { ...base, from, to });
    };
    const move = async (to: DeploymentStatus, error?: DeploymentError) => {
      guardLease();
      const from = status;
      await store.transition(deploymentId, from, to, error ? { error } : undefined);
      status = to;
      await statusChanged(from, to);
    };
    const enter = async (next: PipelineStep) => {
      guardLease();
      step = next;
      await store.appendEvent(deploymentId, { type: "step", data: { step: next } });
    };
    const onRuntimeEvent = (event: RuntimeEvent) => {
      events = events.then(async () => {
        if (lease.signal.aborted) return;
        await store.appendEvent(deploymentId, { type: event.type, data: { message: event.message, ...event.data } });
        // The agent reports when it starts verifying, so the status reflects it during health checks.
        if (event.type === "step" && event.data?.step === "verify" && status === "starting") await move("verifying");
      });
    };

    try {
      ctx = await context.load(record.resourceId);
      await statusChanged("queued", "preparing");
      ensureExecutable(ctx.resource.spec);
      const rollback = record.rollbackOf ? await store.get(record.rollbackOf) : null;
      const log = workspace.buildLog(deploymentId);

      let fetched: FetchedSource | undefined;
      let credential: GitCloneCredential | undefined;
      let paas: PaasConfigV1 | undefined;
      const source = "source" in ctx.resource.spec ? ctx.resource.spec.source : undefined;
      // A Git trigger names its ref and the exact commit it decided on (I35): the commit is fetched.
      const gitRef = record.sourceRef.kind === "git" ? (record.sourceRef.commitSha ?? record.sourceRef.ref) : undefined;
      const repository =
        source?.kind === "git" ? { ...source.repository, ...(gitRef ? { ref: gitRef } : {}) } : undefined;
      // A rollback reuses the artifact and the effective configuration it rolls back to.
      if (!record.artifact && repository) {
        const loaded = ctx;
        await enter("fetch");
        // M3: a linked repository is cloned with a short-lived installation token, here and on the
        // node that builds (M2-B). It is never stored nor logged.
        if (repository.repositoryLinkId && credentials)
          credential = await credentials.forSource(repository, cancellable);
        fetched = await fetcher.fetch(repository, {
          signal: cancellable,
          workdir: workspace.workdir(deploymentId),
          log,
          ...(credential ? { credential: { username: credential.username, token: credential.token } } : {}),
          // NTA-115: a commit only a pull request holds deploys from that pull request (approved,
          // for a fork), or once such a deployment ran it; never from a manual deployment alone.
          allowCommitOutsideRefs: async commitSha =>
            record.trigger === "pull_request" ||
            ((await dependencies.pullRequestCommits?.deployed(loaded.project.id, commitSha)) ?? false),
        });
        const text = await workspace.readPaasYaml(fetched);
        if (text !== null) {
          const parsed = config.parsePaasYaml(text);
          if (!parsed.ok)
            throw new AcornError(
              "INVALID_PAAS_CONFIG",
              `paas.yaml is invalid: ${parsed.error[0]?.message ?? "unknown error"}`,
              {
                path: parsed.error[0]?.path ?? "",
              }
            );
          paas = parsed.value;
        }
      }

      await enter("resolve");
      const effective = rollback?.effectiveConfig ?? config.resolve({ ...ctx, paas }).config;
      await store.writeEffectiveConfig(deploymentId, effective);

      // The server of the environment, resolved once the configuration is known (spec M2 4.2). An
      // offline server fails the deployment at once with AGENT_UNREACHABLE (I24).
      await enter("build");
      const agent = await agents.forEnvironment(ctx.environment.id);
      let artifact: Artifact | undefined = record.artifact;
      if (!artifact) {
        const build = buildOf(effective.resource, paas);
        if (build.type === "compose")
          throw new AcornError("UNSUPPORTED_BUILD_TYPE", "Compose builds are not supported yet");
        if (build.type !== "image") await move("building");
        if (cancellable.aborted) throw cancellable.reason;
        artifact = await agent.build(
          {
            instanceId: ctx.instance.instanceId,
            projectId: ctx.project.id,
            environmentId: ctx.environment.id,
            resourceId: record.resourceId,
            deploymentId,
            build,
            source: fetched,
            repository: fetched ? repository : undefined,
          },
          { signal: cancellable, log, ...(credential ? { credential: credential.token } : {}) }
        );
        await store.writeArtifact(deploymentId, artifact);
      }

      await enter("snapshot");
      const spec = config.derive({
        config: effective,
        instanceId: ctx.instance.instanceId,
        deploymentId,
        revision: record.revision,
        project: { id: ctx.project.id, slug: ctx.project.slug },
        environment: { id: ctx.environment.id, slug: ctx.environment.slug, kind: ctx.environment.kind },
        resource: { id: ctx.resource.id, slug: ctx.resource.slug },
        artifact,
        gitSha: fetched?.commitSha ?? gitShaOf(rollback?.spec),
      });
      ensureValidSpec(spec);
      await store.writeSnapshot(deploymentId, { spec, specHash: config.hash(spec) });

      // M5-B: the values of the secrets are frozen with the revision; a rollback reuses those of
      // the deployment it rolls back to. The agent receives them in memory, never the providers.
      let resolveSecret: SecretResolver | undefined;
      if (secrets && secretRefsOf(spec).length > 0) {
        await enter("secrets");
        const reuse = record.rollbackOf ? await secrets.snapshots.read(record.rollbackOf) : null;
        const frozen = await resolveDeploymentSecrets(spec, {
          providers: secrets.providers,
          environmentId: ctx.environment.id,
          signal: cancellable,
          reuse,
          // The builtin provider reads the variables the deployment started with (NTA-44).
          resourceId: ctx.resource.id,
          variables: ctx.variables,
        });
        await secrets.snapshots.write(deploymentId, frozen);
        resolveSecret = frozenSecretResolver(frozen);
      }
      // M5-K: a preview database is seeded before the applications of the preview first start.
      if (seeder && spec.environment.kind === "preview") {
        await enter("seed");
        await seeder.ensureSeeded({ deploymentId, spec }, { signal: cancellable, log });
      }

      // Last point where a cancellation is honoured: from here on the runtime changes.
      if (cancellable.aborted) throw cancellable.reason;
      await enter("apply");
      await move("starting");
      await context.setResourceStatus(record.resourceId, "deploying");
      let superseded =
        spec.strategy === "recreate" ? await store.supersedeActive(record.resourceId, deploymentId) : null;
      const result = await agent.deploy(spec, {
        signal: lease.signal,
        emit: onRuntimeEvent,
        ...(resolveSecret ? { resolveSecret } : {}),
      });
      await events;

      await enter("verify");
      if (status === "starting") await move("verifying");
      if (!result.healthy) {
        const unhealthy = result.services.filter(entry => !entry.healthy).map(entry => entry.service);
        throw new AcornError("HEALTHCHECK_FAILED", `Unhealthy services: ${unhealthy.join(", ") || "unknown"}`);
      }

      await enter("activate");
      guardLease();
      const activation = await store.activate(deploymentId);
      superseded = activation.superseded ?? superseded;
      await statusChanged(status, "active");
      status = "active";
      await context.setResourceStatus(record.resourceId, "running");
      const base = ref();
      if (base) await bus?.emit("deployment.succeeded", base);
      return { outcome: "active", deploymentId, superseded };
    } catch (error) {
      await events.catch(() => undefined);
      if (lease.signal.aborted || error instanceof LeaseLost) return { outcome: "lease_lost", deploymentId };
      if (cancel.aborted && (CANCELLABLE_STATUSES as readonly DeploymentStatus[]).includes(status)) {
        await move("cancelled", { code: "CANCELLED", message: "Cancelled on request", step });
        return { outcome: "cancelled", deploymentId };
      }
      const failure = toDeploymentError(error, step);
      const runtimeTouched = status === "starting" || status === "verifying";
      try {
        await move("failed", failure);
        if (runtimeTouched) await context.setResourceStatus(record.resourceId, "failed");
        const base = ref();
        if (base) await bus?.emit("deployment.failed", { ...base, errorCode: failure.code });
      } catch {
        // The failure could not be recorded (database down, lease lost): the lease expires and the
        // recovery marks the deployment INTERRUPTED.
      }
      return { outcome: "failed", deploymentId, error: failure };
    } finally {
      clearInterval(renewal);
      await workspace.cleanup(deploymentId).catch(() => undefined);
    }
  }

  async function recoverInterrupted(): Promise<DeploymentRecord[]> {
    const interrupted = await store.failExpiredLeases();
    for (const record of interrupted) {
      await store.appendEvent(record.id, { type: "status_changed", toStatus: "failed", data: { code: "INTERRUPTED" } });
      const ctx = await context.load(record.resourceId).catch(() => undefined);
      if (ctx)
        await bus?.emit("deployment.failed", {
          projectId: ctx.project.id,
          environmentId: ctx.environment.id,
          resourceId: record.resourceId,
          deploymentId: record.id,
          revision: record.revision,
          errorCode: "INTERRUPTED",
        });
    }
    return interrupted;
  }

  return { run, recoverInterrupted };
}
