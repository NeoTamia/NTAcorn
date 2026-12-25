import {
  AcornError,
  CANCELLABLE_STATUSES,
  DEFAULT_ENVIRONMENT,
  isInFlight,
  type DeploymentStatus,
  type Environment,
  type Project,
  type RemoveVolumesPolicy,
  type Resource,
} from "@neotamia/ntacorn-contracts";
import type { BackgroundTasks, ControlPlaneDependencies, Lookups } from "./types";

const ACCEPTED = { status: "accepted" as const };
/** How long a deletion waits for a deployment that started meanwhile. */
const DRAIN_TIMEOUT_MS = 10 * 60_000;

/** How an environment goes. Previews (M3) override the defaults of a manual deletion. */
export interface EnvironmentDeletionOptions {
  /** Default `delete-all` for a preview (I33), `per-retention` otherwise (spec 2.5). */
  volumes?: RemoveVolumesPolicy | undefined;
  /** Cancels the running deployments instead of refusing (a closed pull request, I33). */
  force?: boolean | undefined;
  /** Once no deployment runs, before the runtime cleanup and the rows go (GitHub `inactive`). */
  beforeCleanup?: (() => Promise<void>) | undefined;
  /** Once the environment row is gone. */
  afterCleanup?: (() => Promise<void>) | undefined;
}

/**
 * Orchestrated deletion (spec 2.5): the entity moves to `deleting`, the runtime is cleaned
 * (containers, edge routes, networks; volumes per their retention), then the rows go, children
 * first. The request answers 202 once the entities are marked; the cleanup runs in the background
 * and a failed one leaves them `deleting`, so repeating the DELETE resumes it.
 */
export function createDeletionService(dependencies: ControlPlaneDependencies, find: Lookups, tasks: BackgroundTasks) {
  const { repositories, store, agents, bus, cancellations } = dependencies;
  const pollMs = dependencies.deletionPollMs ?? 1_000;

  /**
   * Refuses while a deployment runs (unless `force` asks the worker to cancel it), then marks the
   * resources deleting and cancels their queued deployments.
   */
  async function prepare(resources: Resource[], force = false): Promise<void> {
    const pending = await repositories.deployments.listPending(resources.map(resource => resource.id));
    const running = pending.filter(record => isInFlight(record.status));
    if (running.length > 0 && !force)
      throw new AcornError(
        "DEPLOYMENT_STATE_CONFLICT",
        "A deployment is running: wait for it to finish or cancel it before deleting"
      );
    // Past `building` a deployment cannot be cancelled: the cleanup waits for it (drained).
    for (const record of running)
      if ((CANCELLABLE_STATUSES as readonly DeploymentStatus[]).includes(record.status))
        await cancellations.request(record.id);
    for (const resource of resources) await repositories.resources.setStatus(resource.id, "deleting");
    for (const record of pending.filter(entry => entry.status === "queued")) {
      try {
        await store.transition(record.id, "queued", "cancelled", {
          error: { code: "CANCELLED", message: "The resource is being deleted" },
        });
        await store.appendEvent(record.id, { type: "status_changed", fromStatus: "queued", toStatus: "cancelled" });
      } catch (error) {
        // Claimed meanwhile: the pipeline fails it at load time, since the resource is deleting.
        if (!(error instanceof AcornError && error.code === "DEPLOYMENT_STATE_CONFLICT")) throw error;
      }
    }
  }

  /** Waits until no deployment of the resource is in flight (one claimed just before `prepare`). */
  async function drained(resourceId: string): Promise<void> {
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;
    while ((await repositories.deployments.listPending([resourceId])).some(record => isInFlight(record.status))) {
      if (Date.now() > deadline)
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `A deployment of resource ${resourceId} is still running`);
      await Bun.sleep(pollMs);
    }
  }

  async function cleanupResource(
    resource: Resource,
    environment: Environment,
    volumes: RemoveVolumesPolicy = "per-retention"
  ): Promise<void> {
    await drained(resource.id);
    // An unreachable server fails the cleanup: the resource stays deleting until a DELETE resumes it.
    const agent = await agents.forEnvironment(environment.id);
    await agent.remove(await find.runtimeRef(resource), { volumes });
    await repositories.resources.remove(resource.id);
    await bus?.emit("resource.deleted", {
      projectId: environment.projectId,
      environmentId: environment.id,
      resourceId: resource.id,
      slug: resource.slug,
      type: resource.type,
    });
  }

  async function cleanupEnvironment(
    environment: Environment,
    resources: Resource[],
    options: EnvironmentDeletionOptions = {}
  ): Promise<void> {
    if (options.beforeCleanup) {
      for (const resource of resources) await drained(resource.id);
      await options.beforeCleanup();
    }
    const volumes = options.volumes ?? (environment.kind === "preview" ? "delete-all" : "per-retention");
    for (const resource of resources) await cleanupResource(resource, environment, volumes);
    await repositories.environments.remove(environment.id);
    await bus?.emit("environment.deleted", {
      projectId: environment.projectId,
      environmentId: environment.id,
      slug: environment.slug,
    });
    await options.afterCleanup?.();
  }

  async function cleanupProject(project: Project, environments: { environment: Environment; resources: Resource[] }[]) {
    for (const entry of environments) await cleanupEnvironment(entry.environment, entry.resources);
    await repositories.projects.remove(project.id);
    await bus?.emit("project.deleted", { projectId: project.id, slug: project.slug });
  }

  return {
    async deleteResource(resourceId: string) {
      const resource = await find.resource(resourceId);
      const environment = await find.environment(resource.environmentId);
      await prepare([resource]);
      tasks.run("resource.delete", () => cleanupResource(resource, environment));
      return ACCEPTED;
    },

    async deleteEnvironment(environmentId: string, options: EnvironmentDeletionOptions = {}) {
      const environment = await find.environment(environmentId);
      // I2: the production environment lives as long as its project.
      if (environment.slug === DEFAULT_ENVIRONMENT.slug && environment.kind === DEFAULT_ENVIRONMENT.kind)
        throw new AcornError("FORBIDDEN", "The production environment is deleted with its project (I2)");
      const resources = await repositories.resources.listByEnvironment(environmentId);
      await prepare(resources, options.force);
      await repositories.environments.markDeleting(environmentId);
      tasks.run("environment.delete", () => cleanupEnvironment(environment, resources, options));
      return ACCEPTED;
    },

    async deleteProject(projectId: string) {
      const project = await find.project(projectId);
      const environments = await Promise.all(
        (await repositories.environments.listByProject(projectId)).map(async environment => ({
          environment,
          resources: await repositories.resources.listByEnvironment(environment.id),
        }))
      );
      await prepare(environments.flatMap(entry => entry.resources));
      await repositories.projects.markDeleting(projectId);
      for (const entry of environments) await repositories.environments.markDeleting(entry.environment.id);
      tasks.run("project.delete", () => cleanupProject(project, environments));
      return ACCEPTED;
    },
  };
}

export type DeletionService = ReturnType<typeof createDeletionService>;
