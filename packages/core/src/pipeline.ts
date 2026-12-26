import {
  AcornError,
  CANCELLABLE_STATUSES,
  DeploymentSpecSchema,
  RESOURCE_TYPES_EXECUTABLE_M1,
  schemaIssues,
  validateDeploymentSpec,
  type AgentRegistry,
  type Artifact,
  type DeploymentContext,
  type DeploymentError,
  type DeploymentRecord,
  type DeploymentSpec,
  type DeploymentStatus,
  type DeploymentStore,
  type DeriveInput,
  type ErrorCode,
  type FetchedSource,
  type GitCloneCredential,
  type GitSource,
  type Issue,
  type LogSink,
  type PaasBuild,
  type PaasConfigV1,
  type PipelineStep,
  type ResolveInput,
  type ResolveResult,
  type ResourceSpec,
  type ResourceStatus,
  type Result,
  type RuntimeEvent,
  type SourceFetcher,
} from "@neotamia/ntacorn-contracts";
import { deriveDeploymentSpec, parsePaasYaml, resolveInheritance, specHash } from "@neotamia/ntacorn-project-config";
import { Value } from "typebox/value";
import type { EventBus } from "./bus";
import { materializeVariableSecrets } from "./secrets";

// Deployment pipeline (spec 4.4): claim, fetch, resolve, build, snapshot, apply, verify, activate.
// It drives ports only; the composition root (apps/api) provides the implementations.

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

/** Build of a resource after the merge: image source, explicit build, paas.yaml, else ./Dockerfile. */
export function buildOf(spec: ResourceSpec, paas: PaasConfigV1 | undefined): PaasBuild {
  if (!("source" in spec))
    throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Resources of type ${spec.type} have no source`);
  if (spec.source.kind === "image") return { type: "image", image: spec.source.image };
  return spec.source.build ?? paas?.build ?? { type: "dockerfile" };
}

function ensureExecutable(spec: ResourceSpec): void {
  if (!(RESOURCE_TYPES_EXECUTABLE_M1 as readonly string[]).includes(spec.type))
    throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Resources of type ${spec.type} cannot be deployed yet`);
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
  const { store, context, agents, fetcher, credentials, workspace, bus } = dependencies;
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

      // Last point where a cancellation is honoured: from here on the runtime changes.
      if (cancellable.aborted) throw cancellable.reason;
      await enter("apply");
      await move("starting");
      await context.setResourceStatus(record.resourceId, "deploying");
      let superseded =
        spec.strategy === "recreate" ? await store.supersedeActive(record.resourceId, deploymentId) : null;
      const result = await agent.deploy(materializeVariableSecrets(spec, ctx), {
        signal: lease.signal,
        emit: onRuntimeEvent,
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
