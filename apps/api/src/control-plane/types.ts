import {
  AcornError,
  type AgentRegistry,
  type CertificateAuthority,
  type DeploymentQueue,
  type DeploymentStatusReporter,
  type DeploymentStore,
  type Environment,
  type GitProvider,
  type Project,
  type Resource,
  type RuntimeResourceRef,
  type Server,
} from "@neotamia/ntacorn-contracts";
import type { ConfigEngine, EventBus } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import type { ServerAgents } from "../agent/registry";
import type { AuthServiceOptions } from "../auth/service";
import type { BackupEngine } from "../backups/engine";
import type { CertificateExpiryJob } from "../certificates/expiry";
import type { GitAppSetup } from "../git/github";
import type { NotificationDependencies } from "../notifications/service";
import type { GitEventQueue } from "../git/queue";
import type { ManifestStateStore } from "../git/states";
import type { TerminalOptions } from "../terminal/service";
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
  /**
   * ACORN_EDGE_HTTPS_PORT (NTA-101): the public HTTPS port of the edges, kept in the URLs of the
   * resources sent out (GitHub, notifications, previews) when it is not 443. Default 443.
   */
  edgeHttpsPort?: number | undefined;
  /**
   * Hosts the instance serves itself (the API and the web app): no resource may attach them, since
   * the edge would merge its route into theirs (security review). Lowercase.
   */
  reservedHosts?: readonly string[] | undefined;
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
  /** M3: the Git provider and the webhook queue. Absent: the Git routes answer GIT_APP_NOT_CONFIGURED. */
  git?: GitDependencies | undefined;
  /** M4 (lot U): Better Auth, mail and the auth settings. Absent: sign-in is off, as without BETTER_AUTH_SECRET. */
  auth?: AuthServiceOptions | undefined;
  /** M4-E: the browser terminal (idle timeout, authorizer, audit log). Defaults of terminal/service.ts. */
  terminal?: TerminalOptions | undefined;
  /**
   * M5 (lot AD): the backup key (ACORN_BACKUP_KEY_FILE) and the engine the pipeline already uses
   * (bootstrap), so that runs, seeds and pre-deployment backups share one. Default: an engine of its own.
   */
  backups?: { key?: Uint8Array | undefined; engine?: BackupEngine | undefined } | undefined;
  /**
   * M5-L (lot AE): the daily certificate expiry job that index.ts runs, also run on demand by
   * POST /certificates/expiry-check (NTA-105). Default: a job of its own on `bus`.
   */
  certificateExpiry?: Pick<CertificateExpiryJob, "run"> | undefined;
  /** M5 (lot AC): the notification queue and burst guard. Absent: the bus is not followed for notifications. */
  notifications?: NotificationDependencies | undefined;
}

/** What the Git integration needs (spec M3 4, 5). */
export interface GitDependencies {
  provider: GitProvider;
  setup: GitAppSetup;
  /** GitHub Deployments API (NTA-19). Absent: nothing is reported. */
  reporter?: DeploymentStatusReporter | undefined;
  /** The dedicated webhook queue (Redis). Absent: webhooks answer RUNTIME_UNAVAILABLE. */
  events?: GitEventQueue | undefined;
  /** Single-use states of the manifest flow. */
  states: ManifestStateStore;
  /**
   * ACORN_GITHUB_WEB_URL: a linked resource clones from the `clone_url` GitHub gives, and from
   * `<web URL>/<owner>/<repo>.git` when GitHub cannot be asked. Default https://github.com.
   */
  webUrl?: string | undefined;
  /** How long a trigger waits for the CI. Default PENDING_TRIGGER_TTL_MS (24 h). */
  pendingTtlMs?: number | undefined;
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
