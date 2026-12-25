import {
  DEFAULT_INSTANCE_DEFAULTS,
  acornLabels,
  networkAliases,
  networkName,
  platformHostname,
  runtimeProjectName,
  type Artifact,
  type DeploymentContext,
  type DeploymentSpec,
  type DeriveInput,
  type EffectiveConfig,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";

export function createTestId(prefix = "test") {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** Fresh ids for one instance, project, environment and resource (UUIDv7). */
export function testIds() {
  return {
    instanceId: Bun.randomUUIDv7(),
    projectId: Bun.randomUUIDv7(),
    environmentId: Bun.randomUUIDv7(),
    resourceId: Bun.randomUUIDv7(),
  };
}
export type TestIds = ReturnType<typeof testIds>;

export const WHOAMI: ResourceSpec = {
  type: "application",
  source: { kind: "image", image: "traefik/whoami" },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
};

export const BASE_DOMAIN = "ntacorn.localhost";

/** `shop/production/web` running traefik/whoami, exposed on its platform hostname. */
export function makeContext(overrides: { ids?: TestIds; spec?: ResourceSpec } = {}): DeploymentContext {
  const ids = overrides.ids ?? testIds();
  const spec = overrides.spec ?? WHOAMI;
  const host = platformHostname({
    resource: "web",
    environment: "production",
    project: "shop",
    baseDomain: BASE_DOMAIN,
  });
  return {
    instance: { instanceId: ids.instanceId, baseDomain: BASE_DOMAIN, defaults: DEFAULT_INSTANCE_DEFAULTS },
    project: { id: ids.projectId, slug: "shop", defaults: {} },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent", defaults: {} },
    resource: { id: ids.resourceId, slug: "web", spec },
    domains: spec.type === "application" && spec.exposure ? [{ host, origin: "platform" }] : [],
    variables: [],
  };
}

/** Effective configuration without any merge logic: the resource spec as is, instance defaults. */
export function makeEffectiveConfig(context: DeploymentContext): EffectiveConfig {
  return {
    schemaVersion: 1,
    resource: context.resource.spec,
    networkScope: context.instance.defaults.network.scope,
    strategy: context.instance.defaults.strategy,
    tls: context.instance.defaults.tls,
    domains: context.domains,
    variables: context.variables
      .filter(variable => !variable.isSecret)
      .map(variable => ({ name: variable.key, value: variable.value }))
      .toSorted((a, b) => a.name.localeCompare(b.name)),
    sources: {},
    conflicts: [],
  };
}

/** A valid DeploymentSpec for a single-service resource (not the real derivation of project-config). */
export function makeDeploymentSpec(input: DeriveInput): DeploymentSpec {
  const resource = input.config.resource;
  const scope = input.config.networkScope;
  const network = networkName(scope, { projectId: input.project.id, environmentId: input.environment.id });
  const ports = "ports" in resource ? (resource.ports ?? []) : [];
  const exposure = resource.type === "application" || resource.type === "container" ? resource.exposure : undefined;
  return {
    schemaVersion: 1,
    instanceId: input.instanceId,
    deploymentId: input.deploymentId,
    revision: input.revision,
    project: input.project,
    environment: input.environment,
    resource: { ...input.resource, type: resource.type },
    strategy: input.config.strategy,
    runtimeProject: runtimeProjectName(input.resource.id),
    services: [
      {
        key: input.resource.slug,
        image: {
          ref: input.artifact.imageRef,
          ...(input.artifact.imageDigest ? { digest: input.artifact.imageDigest } : {}),
        },
        env: [
          ...input.config.variables,
          { name: "ACORN_DEPLOYMENT_ID", value: input.deploymentId },
          { name: "ACORN_REVISION", value: String(input.revision) },
        ].toSorted((a, b) => a.name.localeCompare(b.name)),
        ports,
        networks: [{ key: "app", aliases: networkAliases(input.resource.slug, input.environment.slug, scope) }],
        volumes: [],
        secrets: [],
        restart: "unless-stopped",
        ...(exposure && input.config.domains.length > 0
          ? { edge: { servicePort: exposure.http.port, domains: input.config.domains } }
          : {}),
        labels: acornLabels({
          instanceId: input.instanceId,
          kind: "service",
          projectId: input.project.id,
          environmentId: input.environment.id,
          resourceId: input.resource.id,
          deploymentId: input.deploymentId,
          revision: input.revision,
          networkScope: scope,
        }),
      },
    ],
    networks: [
      {
        key: "app",
        name: network,
        scope,
        labels: acornLabels({
          instanceId: input.instanceId,
          kind: "network",
          projectId: input.project.id,
          networkScope: scope,
        }),
      },
    ],
    volumes: [],
    secrets: [],
  };
}

export const TEST_ARTIFACT: Artifact = {
  imageRef: "traefik/whoami",
  imageDigest: `sha256:${"0".repeat(64)}`,
};
