import {
  AcornError,
  CANCELLABLE_STATUSES,
  RESOURCE_TYPES_EXECUTABLE_M1,
  databaseImage,
  isExecutableDatabase,
  isInFlight,
  type CreateDeployment,
  type DeploymentRecord,
  type DeploymentSourceRef,
  type DeploymentStatus,
  type EnqueueDeploymentInput,
  type Principal,
  type Resource,
} from "@neotamia/ntacorn-contracts";
import { errorFields } from "../logger";
import { buildLogPath, deploymentLogSource, frozenSecretsRedaction, sseResponse } from "./logs";
import { ensureActive, type ControlPlaneDependencies, type Lookups } from "./types";
import { toDeployment, toDeploymentDetail } from "./views";

const CANCELLED_ON_REQUEST = { code: "CANCELLED", message: "Cancelled on request" } as const;

/** Deployments (spec 4.4): enqueue, history, cancellation, rollback, events, logs, restart and stop. */
export function createDeploymentService(dependencies: ControlPlaneDependencies, find: Lookups) {
  const { repositories, store, agents, queue, cancellations, bus, log } = dependencies;
  /** The agent of the resource's server (I24: AGENT_UNREACHABLE at once when it is offline). */
  const agentOf = (resource: Resource) => agents.forEnvironment(resource.environmentId);

  const deployment = async (deploymentId: string): Promise<DeploymentRecord> => {
    const found = await store.get(deploymentId);
    if (!found) throw new AcornError("DEPLOYMENT_NOT_FOUND", `Deployment ${deploymentId} not found`);
    return found;
  };

  function sourceRefOf(resource: Resource, ref: string | undefined): DeploymentSourceRef {
    const spec = resource.spec;
    // M5-J: a postgres database runs the official image of its version, pinned (lot AD).
    if (isExecutableDatabase(spec)) {
      if (ref) throw new AcornError("VALIDATION_ERROR", "`ref` only applies to resources built from Git");
      return { kind: "image", image: databaseImage(spec) };
    }
    if (!(RESOURCE_TYPES_EXECUTABLE_M1 as readonly string[]).includes(spec.type) || !("source" in spec))
      throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Resources of type ${spec.type} cannot be deployed yet`);
    if (spec.source.kind === "image") {
      if (ref) throw new AcornError("VALIDATION_ERROR", "`ref` only applies to resources built from Git");
      return { kind: "image", image: spec.source.image };
    }
    const gitRef = ref ?? spec.source.repository.ref;
    return { kind: "git", url: spec.source.repository.url, ...(gitRef ? { ref: gitRef } : {}) };
  }

  /** PostgreSQL first (source of truth), then Redis. A lost push is recovered by the worker's sweep. */
  async function enqueue(resource: Resource, input: Omit<EnqueueDeploymentInput, "resourceId">) {
    if (!queue) throw new AcornError("RUNTIME_UNAVAILABLE", "The deployment queue is not configured (REDIS_URL)");
    const record = await store.enqueue({ ...input, resourceId: resource.id });
    await store.appendEvent(record.id, { type: "status_changed", toStatus: "queued" });
    try {
      await queue.enqueue({ deploymentId: record.id, resourceId: resource.id });
    } catch (error) {
      log("warn", "deployment.dispatch_failed", { deploymentId: record.id, ...errorFields(error) });
    }
    const { environment } = await find.lineage(resource);
    await bus?.emit("deployment.queued", {
      projectId: environment.projectId,
      environmentId: environment.id,
      resourceId: resource.id,
      deploymentId: record.id,
      revision: record.revision,
      trigger: record.trigger,
    });
    return toDeployment(record);
  }

  async function activeOf(resourceId: string): Promise<DeploymentRecord> {
    const active = await repositories.deployments.findActive(resourceId);
    if (!active) throw new AcornError("DEPLOYMENT_STATE_CONFLICT", "The resource has no active deployment");
    return active;
  }

  return {
    async create(resourceId: string, input: CreateDeployment, principal: Principal) {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      const sourceRef = sourceRefOf(resource, input.ref);
      return enqueue(resource, { trigger: input.trigger ?? "api", triggeredBy: principal.subject, sourceRef });
    },
    /** A deployment the platform asks for (a Git trigger, M3), with its own trigger and source. */
    async queue(resourceId: string, input: Omit<EnqueueDeploymentInput, "resourceId">) {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      return enqueue(resource, input);
    },
    async list(resourceId: string) {
      await find.resource(resourceId);
      return { items: (await repositories.deployments.listByResource(resourceId)).map(toDeployment) };
    },
    get: async (deploymentId: string) => toDeploymentDetail(await deployment(deploymentId)),

    /** Queued: cancelled in PostgreSQL. Preparing or building: the worker aborts it (Redis pub/sub). */
    async cancel(deploymentId: string) {
      let record = await deployment(deploymentId);
      if (record.status === "queued") {
        try {
          const cancelled = await store.transition(deploymentId, "queued", "cancelled", {
            error: CANCELLED_ON_REQUEST,
          });
          await store.appendEvent(deploymentId, {
            type: "status_changed",
            fromStatus: "queued",
            toStatus: "cancelled",
          });
          return toDeployment(cancelled);
        } catch (error) {
          // A worker claimed it meanwhile: cancel the running deployment instead.
          if (!(error instanceof AcornError && error.code === "DEPLOYMENT_STATE_CONFLICT")) throw error;
          record = await deployment(deploymentId);
        }
      }
      if (!(CANCELLABLE_STATUSES as readonly DeploymentStatus[]).includes(record.status))
        throw new AcornError("DEPLOYMENT_NOT_CANCELLABLE", `A ${record.status} deployment can no longer be cancelled`);
      await cancellations.request(deploymentId);
      return toDeployment(record);
    },

    /** A new revision reusing the artifact and effective configuration of a deployment that ran. */
    async rollback(deploymentId: string, principal: Principal) {
      const target = await deployment(deploymentId);
      if (!target.activatedAt || !target.artifact || !target.effectiveConfig)
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", "Only a deployment that became active can be rolled back to");
      const resource = await find.resource(target.resourceId);
      ensureActive(resource, "resource");
      return enqueue(resource, {
        trigger: "rollback",
        triggeredBy: principal.subject,
        sourceRef: target.sourceRef,
        rollbackOf: target.id,
        artifact: target.artifact,
      });
    },

    async events(deploymentId: string) {
      await deployment(deploymentId);
      return { items: await repositories.deployments.listEvents(deploymentId) };
    },

    /** Build or runtime lines of a revision (control-plane/logs.ts, M5-E). */
    async logs(
      deploymentId: string,
      query: { stream?: "build" | "runtime"; follow?: boolean; tail?: number },
      headers = {}
    ) {
      const record = await deployment(deploymentId);
      const resource = await find.resource(record.resourceId);
      const finished = async () => {
        const current = await store.get(deploymentId);
        return !current || !(current.status === "queued" || isInFlight(current.status));
      };
      const source = await deploymentLogSource(
        {
          buildLogPath: buildLogPath(dependencies.stateDir, deploymentId),
          finished,
          // The active deployment, or one the pipeline is applying: its containers are the live ones.
          current: async () =>
            !(await finished()) || (await repositories.deployments.findActive(resource.id))?.id === deploymentId,
          agent: async () => ({
            agent: await agentOf(resource),
            ref: { ...(await find.runtimeRef(resource)), deploymentId },
          }),
          redaction: frozenSecretsRedaction(repositories.deploymentSecrets, deploymentId),
        },
        query
      );
      return sseResponse(source, headers);
    },

    /** NTA-30: restarts the containers of the active deployment, without a new revision. */
    async restart(resourceId: string) {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      await activeOf(resourceId);
      await (await agentOf(resource)).restart(await find.runtimeRef(resource));
      return { status: "accepted" as const };
    },

    async stop(resourceId: string) {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      const active = await activeOf(resourceId);
      await (await agentOf(resource)).stop(await find.runtimeRef(resource));
      await store.transition(active.id, "active", "stopped");
      await store.appendEvent(active.id, { type: "status_changed", fromStatus: "active", toStatus: "stopped" });
      await repositories.resources.setStatus(resourceId, "stopped");
      return { status: "accepted" as const };
    },
  };
}

export type DeploymentService = ReturnType<typeof createDeploymentService>;
