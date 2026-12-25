import { AcornError, type DeploymentContext, type InstanceSettings } from "@neotamia/ntacorn-contracts";
import type { DeploymentContextPort } from "@neotamia/ntacorn-core";
import { toAttachment, type Repositories } from "@neotamia/ntacorn-database";

export interface ContextLoader extends DeploymentContextPort {
  /** Like `load`, also for a resource being deleted (read-only views). */
  read(resourceId: string): Promise<DeploymentContext>;
}

/** Instance settings without the API-only fields. */
export async function instanceSettings(repositories: Repositories): Promise<InstanceSettings> {
  const view = await repositories.instance.get();
  if (!view) throw new AcornError("INTERNAL_ERROR", "The instance settings are not initialized");
  return {
    instanceId: view.instanceId,
    baseDomain: view.baseDomain,
    ...(view.previewDomain ? { previewDomain: view.previewDomain } : {}),
    defaults: view.defaults,
  };
}

/**
 * DeploymentContextPort on the repositories: everything the resolve step reads about a resource.
 * Secret values are decrypted here for the configuration engine only, never returned by the API.
 */
export function createDeploymentContextPort(repositories: Repositories): ContextLoader {
  async function assemble(resourceId: string, allowDeleting: boolean): Promise<DeploymentContext> {
    const resource = await repositories.resources.findById(resourceId);
    if (!resource) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
    // A resource being deleted is never deployed again: the pipeline fails the claimed deployment.
    if (!allowDeleting && resource.status === "deleting")
      throw new AcornError("CONFIG_CONFLICT", "The resource is being deleted");
    const environment = await repositories.environments.findById(resource.environmentId);
    const project = environment && (await repositories.projects.findById(environment.projectId));
    if (!environment || !project)
      throw new AcornError("INTERNAL_ERROR", `The parents of resource ${resourceId} are missing`);
    const [instance, domains, variables] = await Promise.all([
      instanceSettings(repositories),
      repositories.domains.listByResource(resourceId),
      repositories.variables.resolve({ environmentId: environment.id, resourceId }),
    ]);
    return {
      instance,
      project: { id: project.id, slug: project.slug, defaults: project.defaults },
      environment: {
        id: environment.id,
        slug: environment.slug,
        kind: environment.kind,
        defaults: environment.defaults,
      },
      resource: { id: resource.id, slug: resource.slug, spec: resource.spec },
      domains: domains.map(toAttachment),
      variables,
    };
  }

  return {
    read: resourceId => assemble(resourceId, true),
    load: resourceId => assemble(resourceId, false),
    async setResourceStatus(resourceId, status) {
      await repositories.resources.setStatus(resourceId, status);
    },
  };
}
