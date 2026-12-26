import {
  AcornError,
  DATABASE_URL_VARIABLE,
  LOCAL_SERVER_ID,
  isExecutableDatabase,
  type DeploymentContext,
  type InstanceSettings,
  type LinkedResource,
} from "@neotamia/ntacorn-contracts";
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
    const [instance, domains, variables, linkedResources, server] = await Promise.all([
      instanceSettings(repositories),
      repositories.domains.listByResource(resourceId),
      // NTA-25: a preview applies the `preview` profile over `default`.
      repositories.variables.resolve({
        environmentId: environment.id,
        resourceId,
        preview: environment.kind === "preview",
      }),
      linked(resource.spec),
      repositories.servers.get(environment.serverId ?? LOCAL_SERVER_ID),
    ]);
    if (!server) throw new AcornError("INTERNAL_ERROR", `The server of environment ${environment.id} is missing`);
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
      server: {
        id: server.id,
        slug: server.slug,
        kind: server.kind,
        ...(server.baseDomain ? { baseDomain: server.baseDomain } : {}),
      },
      domains: domains.map(toAttachment),
      // PREVIEW_URL comes from the configuration engine, which knows the resource's URL (NTA-25).
      variables,
      ...(linkedResources ? { linkedResources } : {}),
    };
  }

  async function databaseUrlOf(resourceId: string, environmentId: string): Promise<{ databaseUrl?: string }> {
    const variables = await repositories.variables.resolve({ environmentId, resourceId });
    const url = variables.find(entry => entry.level === "resource" && entry.key === DATABASE_URL_VARIABLE)?.value;
    return url ? { databaseUrl: url } : {};
  }

  /** Targets of the bindings that exist; the configuration engine checks them (NTA-83). */
  async function linked(spec: DeploymentContext["resource"]["spec"]): Promise<LinkedResource[] | undefined> {
    const ids = [...new Set(("bindings" in spec ? (spec.bindings ?? []) : []).map(binding => binding.resourceId))];
    if (ids.length === 0) return undefined;
    const targets = (await Promise.all(ids.map(id => repositories.resources.findById(id)))).filter(
      target => target !== null
    );
    return Promise.all(
      targets.map(async target => ({
        id: target.id,
        slug: target.slug,
        environmentId: target.environmentId,
        spec: target.spec,
        // M5-J: the URL a binding to a postgres database injects, decrypted like the variables.
        ...(isExecutableDatabase(target.spec) ? await databaseUrlOf(target.id, target.environmentId) : {}),
      }))
    );
  }

  return {
    read: resourceId => assemble(resourceId, true),
    load: resourceId => assemble(resourceId, false),
    async setResourceStatus(resourceId, status) {
      await repositories.resources.setStatus(resourceId, status);
    },
  };
}
