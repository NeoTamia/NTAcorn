import {
  AcornError,
  type AgentRegistry,
  type CertificateAuthority,
  type DeploymentQueue,
  type DeploymentStore,
  type Environment,
  type Project,
  type Resource,
  type RuntimeResourceRef,
  type Server,
} from "@neotamia/ntacorn-contracts";
import type { ConfigEngine, EventBus } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import type { ServerAgents } from "../agent/registry";
import type { Logger } from "../logger";
import type { CancellationChannel } from "../worker/cancellation";
import type { ContextLoader } from "./context";

export interface ControlPlaneDependencies {
  repositories: Repositories;
  store: DeploymentStore;
  context: ContextLoader;
  /**
   * Agent of each server (M2): resource commands, logs and deletions go to the agent of the
   * resource's environment. `remember` and `forget` keep its view of the servers current.
   */
  agents: AgentRegistry & Partial<Pick<ServerAgents, "remember" | "forget">>;
  /** Instance CA (M2-C): signs the agents' CSRs at their join. Without it, joins are refused. */
  certificateAuthority?: CertificateAuthority | undefined;
  /** ACORN_PUBLIC_URL, written in the join command. */
  publicUrl?: string | undefined;
  /** A remote server joined: the heartbeat checks it at once. Not awaited. */
  onServerJoined?: ((server: Server) => void) | undefined;
  /** Absent without REDIS_URL: deployments are refused with RUNTIME_UNAVAILABLE. */
  queue?: DeploymentQueue | undefined;
  cancellations: CancellationChannel;
  config: ConfigEngine;
  /** ACORN_STATE_DIR, where the workspace writes build logs. */
  stateDir: string;
  bus?: EventBus | undefined;
  log: Logger;
  /** Delay between two checks while a deletion waits for a running deployment. Default 1 s. */
  deletionPollMs?: number | undefined;
}

/** Background work started by a request (deletions), awaited by tests and at shutdown. */
export interface BackgroundTasks {
  run(task: string, work: () => Promise<void>): void;
  idle(): Promise<void>;
}

export function createBackgroundTasks(log: Logger): BackgroundTasks {
  const pending = new Set<Promise<void>>();
  return {
    run(task, work) {
      const promise = work()
        .catch(error => {
          const code = error instanceof AcornError ? error.code : undefined;
          log("error", "task.failed", {
            task,
            errorType: error instanceof Error ? error.name : "UnknownError",
            errorCode: code,
          });
        })
        .finally(() => pending.delete(promise));
      pending.add(promise);
    },
    async idle() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
  };
}

/** Lookups shared by the services: each throws the stable NOT_FOUND code of its entity. */
export function createLookups(repositories: Repositories) {
  const project = async (projectId: string): Promise<Project> => {
    const found = await repositories.projects.findById(projectId);
    if (!found) throw new AcornError("PROJECT_NOT_FOUND", `Project ${projectId} not found`);
    return found;
  };
  const environment = async (environmentId: string): Promise<Environment> => {
    const found = await repositories.environments.findById(environmentId);
    if (!found) throw new AcornError("ENVIRONMENT_NOT_FOUND", `Environment ${environmentId} not found`);
    return found;
  };
  const resource = async (resourceId: string): Promise<Resource> => {
    const found = await repositories.resources.findById(resourceId);
    if (!found) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
    return found;
  };
  /** The parents of a resource, for event payloads, the platform hostname and runtime references. */
  const lineage = async (target: Resource) => {
    const env = await environment(target.environmentId);
    return { resource: target, environment: env, project: await project(env.projectId) };
  };
  const runtimeRef = async (target: Resource): Promise<RuntimeResourceRef> => {
    const instance = await repositories.instance.get();
    if (!instance) throw new AcornError("INTERNAL_ERROR", "The instance settings are not initialized");
    const { environment: env } = await lineage(target);
    return {
      instanceId: instance.instanceId,
      projectId: env.projectId,
      environmentId: env.id,
      resourceId: target.id,
      ...(env.serverId ? { serverId: env.serverId } : {}),
    };
  };
  return { project, environment, resource, lineage, runtimeRef };
}
export type Lookups = ReturnType<typeof createLookups>;

/** Nothing new is created below an entity being deleted (spec 2.5). */
export function ensureActive(entity: { status: string }, what: string): void {
  if (entity.status === "deleting") throw new AcornError("CONFIG_CONFLICT", `The ${what} is being deleted`);
}
