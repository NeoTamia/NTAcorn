import { createCatalogService } from "./catalog";
import { createDeletionService } from "./deletion";
import { createDeploymentService } from "./deployments";
import { createGitService } from "./git";
import { createServerService } from "./servers";
import { createBackgroundTasks, createLookups, type ControlPlaneDependencies } from "./types";

export { createDeploymentContextPort, type ContextLoader } from "./context";
export type { ControlPlaneDependencies } from "./types";

/** Services behind API v1. Each throws AcornError with a stable code, mapped to a problem document. */
export function createControlPlane(dependencies: ControlPlaneDependencies) {
  const find = createLookups(dependencies.repositories);
  const tasks = createBackgroundTasks(dependencies.log);
  return {
    catalog: createCatalogService(dependencies, find),
    deployments: createDeploymentService(dependencies, find),
    deletion: createDeletionService(dependencies, find, tasks),
    servers: createServerService(dependencies),
    git: createGitService(dependencies),
    /** Resolves once the background deletions are done (tests, shutdown). */
    idle: () => tasks.idle(),
  };
}

export type ControlPlane = ReturnType<typeof createControlPlane>;
