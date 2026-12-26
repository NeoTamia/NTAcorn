import {
  AcornError,
  builtImageTag,
  type Artifact,
  type CreateDomain,
  type CreateEnvironment,
  type CreateProject,
  type CreateResource,
  type DeploymentContext,
  type EffectiveConfig,
  type EffectiveConfigView,
  type Environment,
  type Issue,
  type PaasConfigV1,
  type Resource,
  type ResourceSpec,
  type UpdateDomain,
  type UpdateEnvironment,
  type UpdateInstanceSettings,
  type UpdateProject,
  type UpdateResource,
  type ValidateConfig,
  type ValidateConfigResult,
  type VariableInput,
  type VariableProfile,
} from "@neotamia/ntacorn-contracts";
import { gitShaOf } from "@neotamia/ntacorn-core";
import { platformHostOf } from "./hosts";
import { templateEnvironment } from "./previews";
import { ensureActive, type ControlPlaneDependencies, type Lookups } from "./types";

const unescapePointer = (segment: string) => segment.replaceAll("~1", "/").replaceAll("~0", "~");
const segments = (path: string) => path.split("/").slice(1).map(unescapePointer);

/** The repository of a spec's Git source, if any. */
const gitRepositoryOf = (spec: ResourceSpec) =>
  "source" in spec && spec.source.kind === "git" ? spec.source.repository : undefined;

/**
 * The repository link of a resource is set by `PUT /resources/:id/repository`, never by its spec
 * (security review): the pipeline clones with the installation token of the link the spec names and
 * sends it to the spec's URL, so a spec naming another resource's link, or moving the URL of its own,
 * would hand that token to whoever wrote the spec.
 */
function ensureLinkUnchanged(next: ResourceSpec, current: ResourceSpec | undefined): void {
  const wanted = gitRepositoryOf(next);
  if (!wanted?.repositoryLinkId) return;
  const kept = current ? gitRepositoryOf(current) : undefined;
  if (wanted.repositoryLinkId === kept?.repositoryLinkId && wanted.url === kept.url) return;
  throw new AcornError(
    "VALIDATION_ERROR",
    "repositoryLinkId is set by linking a repository to the resource, with the link's clone URL",
    { field: "spec.source.repository.repositoryLinkId" }
  );
}

/**
 * paas.yaml as far as the active deployment used it, rebuilt from the fields its effective
 * configuration took from the file. The view never fetches the repository, so without this every
 * resource with a paas.yaml would always report pending changes.
 */
export function paasFromEffectiveConfig(effective: EffectiveConfig): PaasConfigV1 | undefined {
  const paas: Record<string, unknown> = { version: 1 };
  let used = false;
  for (const [target, source] of Object.entries(effective.sources)) {
    if (source.kind !== "file") continue;
    let value: unknown = effective;
    for (const key of segments(target)) value = (value as Record<string, unknown> | undefined)?.[key];
    if (value === undefined) continue;
    const path = segments(source.path);
    const last = path.pop();
    if (last === undefined) continue;
    let node = paas;
    for (const key of path) node = (node[key] ??= {}) as Record<string, unknown>;
    node[last] = value;
    used = true;
  }
  return used ? (paas as unknown as PaasConfigV1) : undefined;
}

/** Projects, environments, resources, domains, variables, instance settings and configuration views. */
export function createCatalogService(dependencies: ControlPlaneDependencies, find: Lookups) {
  const { repositories, bus, config, context } = dependencies;

  const platformHost = (environmentId: string, resourceSlug: string) =>
    platformHostOf(repositories, find, environmentId, resourceSlug);

  const resourceEvent = async (name: "resource.created" | "resource.updated", resource: Resource) => {
    const { environment } = await find.lineage(resource);
    await bus?.emit(name, {
      projectId: environment.projectId,
      environmentId: environment.id,
      resourceId: resource.id,
      slug: resource.slug,
      type: resource.type,
    });
  };

  const domainEvent = async (
    name: "domain.attached" | "domain.detached",
    domain: { resourceId: string; host: string; origin: "platform" | "custom" }
  ) => {
    const resource = await repositories.resources.findById(domain.resourceId);
    if (!resource) return;
    const { environment } = await find.lineage(resource);
    await bus?.emit(name, {
      projectId: environment.projectId,
      environmentId: environment.id,
      resourceId: resource.id,
      host: domain.host,
      origin: domain.origin,
    });
  };

  /** What a deployment would build now, for the effective configuration view (NTA-44). */
  const placeholderArtifact = (ctx: DeploymentContext): Artifact => {
    const spec = ctx.resource.spec;
    if ("source" in spec && spec.source.kind === "image") return { imageRef: spec.source.image };
    return { imageRef: builtImageTag(ctx.resource.id, ctx.resource.id) };
  };

  return {
    async instance() {
      const settings = await repositories.instance.get();
      if (!settings) throw new AcornError("INTERNAL_ERROR", "The instance settings are not initialized");
      return settings;
    },
    updateInstance: (input: UpdateInstanceSettings) => repositories.instance.update(input),

    listProjects: async () => ({ items: await repositories.projects.list() }),
    async createProject(input: CreateProject) {
      const { project, environment } = await repositories.projects.create(input);
      await bus?.emit("project.created", { projectId: project.id, slug: project.slug });
      await bus?.emit("environment.created", {
        projectId: project.id,
        environmentId: environment.id,
        slug: environment.slug,
      });
      return project;
    },
    project: (projectId: string) => find.project(projectId),
    async updateProject(projectId: string, input: UpdateProject) {
      ensureActive(await find.project(projectId), "project");
      const updated = await repositories.projects.update(projectId, input);
      if (!updated) throw new AcornError("PROJECT_NOT_FOUND", `Project ${projectId} not found`);
      return updated;
    },

    async listEnvironments(projectId: string) {
      await find.project(projectId);
      return { items: await repositories.environments.listByProject(projectId) };
    },
    async createEnvironment(projectId: string, input: CreateEnvironment) {
      ensureActive(await find.project(projectId), "project");
      // The repository checks the server exists and I21.
      const environment = await repositories.environments.create(projectId, input);
      await bus?.emit("environment.created", { projectId, environmentId: environment.id, slug: environment.slug });
      return environment;
    },
    environment: (environmentId: string) => find.environment(environmentId),
    async updateEnvironment(environmentId: string, input: UpdateEnvironment) {
      const current = await find.environment(environmentId);
      ensureActive(current, "environment");
      const { serverId, ...fields } = input;
      let updated: Environment | null = current;
      // Moving first: a refused move (I20, I21) changes nothing else.
      if (serverId !== undefined && serverId !== current.serverId)
        updated = await repositories.environments.assignServer(environmentId, serverId);
      if (updated && (fields.name !== undefined || fields.defaults !== undefined))
        updated = await repositories.environments.update(environmentId, fields);
      if (!updated) throw new AcornError("ENVIRONMENT_NOT_FOUND", `Environment ${environmentId} not found`);
      return updated;
    },

    async listResources(environmentId: string) {
      await find.environment(environmentId);
      return { items: await repositories.resources.listByEnvironment(environmentId) };
    },
    async createResource(environmentId: string, input: CreateResource) {
      const environment = await find.environment(environmentId);
      ensureActive(environment, "environment");
      ensureActive(await find.project(environment.projectId), "project");
      ensureLinkUnchanged(input.spec, undefined);
      const resource = await repositories.resources.create(environmentId, input, {
        platformHost: await platformHost(environmentId, input.slug),
      });
      await resourceEvent("resource.created", resource);
      return resource;
    },
    resource: (resourceId: string) => find.resource(resourceId),
    async updateResource(resourceId: string, input: UpdateResource, ifMatch: string) {
      const current = await find.resource(resourceId);
      ensureActive(current, "resource");
      if (input.spec) ensureLinkUnchanged(input.spec, current.spec);
      const expected = Number(ifMatch.replaceAll('"', ""));
      const updated = await repositories.resources.update(resourceId, input, expected, {
        platformHost: await platformHost(current.environmentId, current.slug),
      });
      if (!updated)
        throw new AcornError(
          "SPEC_VERSION_CONFLICT",
          `The resource is at specVersion ${(await find.resource(resourceId)).specVersion}, not ${expected}`
        );
      await resourceEvent("resource.updated", updated);
      return updated;
    },

    /** `profile: "preview"` only on an environment, the template of the project's previews (NTA-25). */
    async listVariables(scope: VariableScopeInput) {
      return { items: await repositories.variables.list(await variableScope(scope)) };
    },
    async replaceVariables(scope: VariableScopeInput, variables: VariableInput[]) {
      return { items: await repositories.variables.replace(await variableScope(scope, true), variables) };
    },

    async listDomains(resourceId: string) {
      await find.resource(resourceId);
      return { items: await repositories.domains.listByResource(resourceId) };
    },
    async attachDomain(resourceId: string, input: CreateDomain) {
      ensureActive(await find.resource(resourceId), "resource");
      if (dependencies.reservedHosts?.includes(input.host.toLowerCase()))
        throw new AcornError("DOMAIN_TAKEN", "This host is served by NTAcorn itself");
      const domain = await repositories.domains.attach(resourceId, { ...input, origin: "custom" });
      await domainEvent("domain.attached", domain);
      return domain;
    },
    async updateDomain(domainId: string, input: UpdateDomain) {
      const updated = await repositories.domains.update(domainId, input);
      if (!updated) throw new AcornError("DOMAIN_NOT_FOUND", `Domain ${domainId} not found`);
      return updated;
    },
    async detachDomain(domainId: string) {
      const domain = await repositories.domains.findById(domainId);
      if (!domain) throw new AcornError("DOMAIN_NOT_FOUND", `Domain ${domainId} not found`);
      if (domain.origin === "platform")
        throw new AcornError(
          "VALIDATION_ERROR",
          "The platform domain follows the exposure of the resource: remove `exposure.http` instead"
        );
      await repositories.domains.detach(domainId);
      await domainEvent("domain.detached", domain);
      return { status: "accepted" as const };
    },

    /** The configuration a deployment would run with now, and whether it differs from the active one. */
    async effectiveConfig(resourceId: string): Promise<EffectiveConfigView> {
      const ctx = await context.read(resourceId);
      const resource = await find.resource(resourceId);
      // During a recreate deployment the previous one stays the reference until the new one is
      // active, so the configuration it runs with does not show as pending meanwhile (NTA-85).
      const active = await repositories.deployments.findCurrent(resourceId);
      // paas.yaml is only read by a deployment (fetch step): the view reuses what the active
      // deployment took from it, so that only changes made through the API show as pending.
      const paas = active?.effectiveConfig ? paasFromEffectiveConfig(active.effectiveConfig) : undefined;
      const { config: effective } = config.resolve({ ...ctx, paas });
      const spec = config.derive({
        config: effective,
        instanceId: ctx.instance.instanceId,
        // Derived with the identity of the active deployment, so equal inputs give its specHash back.
        deploymentId: active?.id ?? resource.id,
        revision: active?.revision ?? resource.lastRevision + 1,
        project: { id: ctx.project.id, slug: ctx.project.slug },
        environment: { id: ctx.environment.id, slug: ctx.environment.slug, kind: ctx.environment.kind },
        resource: { id: ctx.resource.id, slug: ctx.resource.slug },
        artifact: active?.artifact ?? placeholderArtifact(ctx),
        gitSha: gitShaOf(active?.spec),
      });
      const currentSpecHash = config.hash(spec);
      return {
        config: effective,
        currentSpecHash,
        ...(active?.specHash ? { activeSpecHash: active.specHash } : {}),
        pendingChanges: currentSpecHash !== active?.specHash,
      };
    },

    /** `acorn validate`: parses paas.yaml; services without a matching resource slug are warnings. */
    validateConfig(input: ValidateConfig): ValidateConfigResult {
      const parsed = config.parsePaasYaml(input.content);
      if (!parsed.ok) return { valid: false, issues: parsed.error };
      const issues: Issue[] = [];
      if (input.resourceSlugs)
        for (const key of Object.keys(parsed.value.services ?? {}))
          if (!input.resourceSlugs.includes(key))
            issues.push({
              path: `/services/${key}`,
              code: "UNKNOWN_SERVICE",
              message: `No resource named "${key}" in this environment`,
              severity: "warning",
            });
      return { valid: true, config: parsed.value, issues };
    },
  };

  async function variableScope(scope: VariableScopeInput, write = false) {
    if (scope.resourceId) {
      if (scope.profile === "preview")
        throw new AcornError("VALIDATION_ERROR", "The preview profile applies to environment variables only");
      const resource = await find.resource(scope.resourceId);
      if (write) ensureActive(resource, "resource");
      return { environmentId: resource.environmentId, resourceId: resource.id };
    }
    const environment = await find.environment(scope.environmentId ?? "");
    if (write) ensureActive(environment, "environment");
    if (scope.profile !== "preview") return { environmentId: environment.id };
    // The preview profile belongs to the environment the previews copy (spec M3 4).
    const template = await templateEnvironment(repositories, environment.projectId);
    if (template?.id !== environment.id)
      throw new AcornError(
        "VALIDATION_ERROR",
        "The preview profile applies to the template environment of the project's preview policy only"
      );
    return { environmentId: environment.id, profile: "preview" as const };
  }
}

export type CatalogService = ReturnType<typeof createCatalogService>;

export interface VariableScopeInput {
  environmentId?: string;
  resourceId?: string;
  profile?: VariableProfile | undefined;
}
