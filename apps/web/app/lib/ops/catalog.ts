import { unwrap, type ApiClient } from "@neotamia/ntacorn-api-client";
import type { Environment, Project, Resource } from "@neotamia/ntacorn-contracts";

// The whole catalog (projects, environments, resources) in one walk, for the views that cross
// projects (palette, repository links, previews). The API has no instance-wide listing, so this
// follows the project tree; each level is fetched in parallel.

export interface CatalogEntry {
  project: Project;
  environment: Environment;
  resource: Resource;
}

export interface Catalog {
  projects: Project[];
  environments: { project: Project; environment: Environment }[];
  resources: CatalogEntry[];
}

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);

export async function loadCatalog(api: ApiClient): Promise<Catalog> {
  const { items: projects } = await unwrap(api.api.v1.projects.get());
  const environments = (
    await Promise.all(
      projects.map(async project => {
        const { items } = await unwrap(api.api.v1.projects({ projectId: project.id }).environments.get());
        return items.map(environment => ({ project, environment }));
      })
    )
  ).flat();
  const resources = (
    await Promise.all(
      environments.map(async ({ project, environment }) => {
        const { items } = await unwrap(api.api.v1.environments({ environmentId: environment.id }).resources.get());
        return items.map(resource => ({ project, environment, resource }));
      })
    )
  ).flat();
  return {
    projects: projects.toSorted(byName),
    environments: environments.toSorted((a, b) => byName(a.project, b.project) || byName(a.environment, b.environment)),
    resources: resources.toSorted(
      (a, b) => byName(a.project, b.project) || byName(a.environment, b.environment) || byName(a.resource, b.resource)
    ),
  };
}

/** What CASL conditions read on a resource (environment kind and server). */
export function resourceSubject(entry: CatalogEntry) {
  return {
    type: "Resource" as const,
    id: entry.resource.id,
    project: { id: entry.project.id },
    environment: {
      id: entry.environment.id,
      kind: entry.environment.kind,
      ...(entry.environment.serverId ? { serverId: entry.environment.serverId } : {}),
    },
  };
}
