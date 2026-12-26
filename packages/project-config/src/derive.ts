import {
  HealthCheckSpecSchema,
  POSTGRES_DATA_PATH,
  POSTGRES_PGDATA,
  POSTGRES_PORT,
  isExecutableDatabase,
  LABELS,
  acornLabels,
  applyDefaults,
  getPrimaryHost,
  isExposed,
  isReservedEnvKey,
  networkAliases,
  networkName,
  runtimeProjectName,
  volumeName,
  type DeploymentSpec,
  type DeriveInput,
  type EdgeRouteSpec,
  type EnvEntry,
  type HealthCheckSpec,
  type Port,
  type ResourceSpec,
  type ResourceVolume,
  type SecretMountSpec,
  type ServiceSpec,
  type VolumeRetention,
  type VolumeSpec,
} from "@neotamia/ntacorn-contracts";
import { bindingVariables } from "./bindings";
import { canonicalize } from "./hash";
import { PREVIEW_URL_VARIABLE, isEdgeLabel, isReservedLabel } from "./resolve";
import { clone, compareStrings } from "./tree";

/** Key of the single network of a resource inside its spec. */
export const APP_NETWORK_KEY = "app";
export const DEFAULT_RESTART = "unless-stopped" as const;

/** Strategies served over plain HTTP by the edge (spec 3.7). */
const PLAIN_HTTP = new Set(["off", "platform_only"]);

/** URL of the primary domain, https unless its TLS strategy serves plain HTTP. */
function primaryUrl(route: EdgeRouteSpec | undefined): string | undefined {
  if (!route) return undefined;
  const host = getPrimaryHost(route);
  const domain = route.domains.find(entry => entry.host === host);
  const strategy = domain?.tls ?? route.tlsDefault;
  return `${strategy !== undefined && PLAIN_HTTP.has(strategy) ? "http" : "https"}://${host}`;
}

/** Declared ports, plus the exposed one as an http port when none declares it; a database its engine port. */
function portsOf(resource: ResourceSpec): Port[] {
  if (isExecutableDatabase(resource)) return [{ name: "postgres", containerPort: POSTGRES_PORT, protocol: "tcp" }];
  const ports = "ports" in resource ? [...(resource.ports ?? [])] : [];
  if (isExposed(resource) && "exposure" in resource && resource.exposure) {
    const port = resource.exposure.http.port;
    if (!ports.some(entry => entry.containerPort === port && entry.protocol === "http")) {
      const names = new Set(ports.map(entry => entry.name));
      ports.push({ name: names.has("http") ? `http-${port}` : "http", containerPort: port, protocol: "http" });
    }
  }
  return ports;
}

/** Timing defaults filled, and the http port made explicit (the exposed port, else the first http port). */
function healthCheckOf(resource: ResourceSpec, ports: Port[]): HealthCheckSpec | undefined {
  // M5-J: the official image ships pg_isready; it answers once the server accepts connections.
  if (isExecutableDatabase(resource))
    return applyDefaults(HealthCheckSpecSchema, {
      type: "command",
      command: ["pg_isready", "--username=postgres", "--quiet"],
    }) as HealthCheckSpec;
  if (!("healthCheck" in resource) || !resource.healthCheck) return undefined;
  const check = applyDefaults(HealthCheckSpecSchema, clone(resource.healthCheck)) as HealthCheckSpec;
  if (check.type !== "http" || check.port !== undefined) return check;
  const port =
    ("exposure" in resource ? resource.exposure?.http.port : undefined) ??
    ports.find(entry => entry.protocol === "http")?.containerPort;
  return port === undefined ? check : { ...check, port };
}

/** Retain for permanent environments and for data types, delete in previews (spec 2.5). */
function retentionOf(resource: ResourceSpec, kind: DeriveInput["environment"]["kind"]): VolumeRetention {
  if (kind === "permanent" || resource.type === "database" || resource.type === "cache") return "retain";
  return "delete";
}

/** The volumes of the resource; a postgres database without any gets `data` on its cluster path (M5-J). */
function volumesOf(resource: ResourceSpec): ResourceVolume[] {
  const declared = "volumes" in resource ? (resource.volumes ?? []) : [];
  if (isExecutableDatabase(resource) && declared.length === 0) return [{ name: "data", mountPath: POSTGRES_DATA_PATH }];
  return declared;
}

/** Variables an engine needs, unless the user sets them: PGDATA below the volume root for postgres. */
function engineVariables(resource: ResourceSpec): EnvEntry[] {
  return isExecutableDatabase(resource) ? [{ name: "PGDATA", value: POSTGRES_PGDATA }] : [];
}

/**
 * Secret variables become the deployment's secrets (M5-A), keyed by the variable name: a file when
 * the variable has a mount path, an environment variable otherwise. Their values are resolved at
 * apply time; the service env keeps the clear variables only.
 */
function secretsOf(config: DeriveInput["config"]): SecretMountSpec[] {
  const files = new Map((config.secretMounts ?? []).map(mount => [mount.name, mount.path]));
  return config.variables
    .flatMap(entry => ("secretRef" in entry && !isReservedEnvKey(entry.name) ? [entry] : []))
    .map(entry => {
      const path = files.get(entry.name);
      return {
        key: entry.name,
        secretRef: entry.secretRef,
        target: path === undefined ? { kind: "env" as const, name: entry.name } : { kind: "file" as const, path },
      };
    })
    .toSorted((a, b) => compareStrings(a.key, b.key));
}

/** Secrets of the bindings (M5-J): a database's connection URL, as environment variables. */
function bindingSecretsOf(config: DeriveInput["config"]): SecretMountSpec[] {
  return (config.bindings ?? []).flatMap(binding =>
    (binding.secrets ?? []).map(secret => ({
      key: secret.name,
      secretRef: secret.secretRef,
      target: { kind: "env" as const, name: secret.name },
    }))
  );
}

function platformVariables(input: DeriveInput, url: string | undefined): EnvEntry[] {
  const entries: EnvEntry[] = [
    { name: "ACORN_DEPLOYMENT_ID", value: input.deploymentId },
    { name: "ACORN_ENVIRONMENT", value: input.environment.slug },
    { name: "ACORN_REVISION", value: String(input.revision) },
  ];
  if (url !== undefined) entries.push({ name: "ACORN_URL", value: url });
  if (input.gitSha !== undefined) entries.push({ name: "ACORN_GIT_SHA", value: input.gitSha });
  if (url !== undefined && input.environment.kind === "preview")
    entries.push({ name: PREVIEW_URL_VARIABLE, value: url });
  return entries;
}

/**
 * The only producer of DeploymentSpec (I16). Deterministic (I17): the same inputs give the same
 * spec, keys sorted, so the same specHash. One service named after the resource, on the network of
 * its scope; platform variables (ACORN_*, PREVIEW_URL in previews) override user variables of the
 * same name; each binding adds `<PREFIX>_HOST` and `<PREFIX>_PORT` (NTA-83), a database binding its
 * URL as a secret (M5-J); edge present only
 * for an exposed resource with domains (I10). Secret variables become `secrets` (M5-A), never env
 * values; a postgres database gets its engine port, data volume, PGDATA and health check (M5-J).
 */
export function deriveDeploymentSpec(input: DeriveInput): DeploymentSpec {
  const { config, project, environment } = input;
  const resource = config.resource;
  const scope = config.networkScope;
  const ids = { projectId: project.id, environmentId: environment.id, resourceId: input.resource.id };

  const ports = portsOf(resource);
  const edge: EdgeRouteSpec | undefined =
    isExposed(resource) && "exposure" in resource && resource.exposure && config.domains.length > 0
      ? {
          domains: config.domains,
          tlsDefault: config.tls.strategy,
          servicePort: resource.exposure.http.port,
          ...(resource.exposure.http.basicAuth ? { basicAuth: resource.exposure.http.basicAuth } : {}),
          ...(resource.exposure.http.customLabels ? { customLabels: resource.exposure.http.customLabels } : {}),
        }
      : undefined;

  const platform = platformVariables(input, primaryUrl(edge));
  const platformNames = new Set(platform.map(entry => entry.name));
  const secrets = [...secretsOf(config), ...bindingSecretsOf(config)]
    .filter(secret => !platformNames.has(secret.key))
    .toSorted((a, b) => compareStrings(a.key, b.key));
  const userNames = new Set(config.variables.map(entry => entry.name));
  // Binding variables never collide with user or platform ones: the resolve step refuses that.
  const env = [
    ...config.variables.filter(
      entry => "value" in entry && !isReservedEnvKey(entry.name) && !platformNames.has(entry.name)
    ),
    ...engineVariables(resource).filter(entry => !userNames.has(entry.name)),
    ...(config.bindings ?? []).flatMap(bindingVariables),
    ...platform,
  ].toSorted((a, b) => compareStrings(a.name, b.name));

  const retention = retentionOf(resource, environment.kind);
  const resourceVolumes = volumesOf(resource);
  const volumes: VolumeSpec[] = resourceVolumes.map(volume => ({
    key: volume.name,
    name: volumeName(input.resource.id, volume.name),
    retention: volume.retention ?? retention,
    labels: {
      ...acornLabels({ instanceId: input.instanceId, kind: "volume", ...ids }),
      [LABELS.volumeRetention]: volume.retention ?? retention,
    },
  }));

  const userLabels = Object.fromEntries(
    Object.entries("labels" in resource ? (resource.labels ?? {}) : {}).filter(
      ([key]) => !isEdgeLabel(key) && !isReservedLabel(key)
    )
  );
  const healthCheck = healthCheckOf(resource, ports);
  const service: ServiceSpec = {
    key: input.resource.slug,
    image: {
      ref: input.artifact.imageRef,
      ...(input.artifact.imageDigest ? { digest: input.artifact.imageDigest } : {}),
    },
    ...("command" in resource && resource.command ? { command: resource.command } : {}),
    env,
    ports,
    networks: [{ key: APP_NETWORK_KEY, aliases: networkAliases(input.resource.slug, environment.slug, scope) }],
    volumes: resourceVolumes.map(volume => ({ key: volume.name, mountPath: volume.mountPath })),
    secrets: secrets.map(secret => secret.key),
    ...(healthCheck ? { healthCheck } : {}),
    ...(config.limits && Object.keys(config.limits).length > 0 ? { limits: config.limits } : {}),
    restart: ("restart" in resource ? resource.restart : undefined) ?? DEFAULT_RESTART,
    ...(edge ? { edge } : {}),
    labels: {
      ...userLabels,
      ...acornLabels({
        instanceId: input.instanceId,
        kind: "service",
        ...ids,
        deploymentId: input.deploymentId,
        revision: input.revision,
        networkScope: scope,
      }),
    },
  };

  return canonicalize<DeploymentSpec>({
    schemaVersion: 1,
    instanceId: input.instanceId,
    deploymentId: input.deploymentId,
    revision: input.revision,
    project: { id: project.id, slug: project.slug },
    environment: { id: environment.id, slug: environment.slug, kind: environment.kind },
    resource: { id: input.resource.id, slug: input.resource.slug, type: resource.type },
    strategy: config.strategy,
    runtimeProject: runtimeProjectName(input.resource.id),
    services: [service],
    networks: [
      {
        key: APP_NETWORK_KEY,
        name: networkName(scope, { projectId: project.id, environmentId: environment.id }),
        scope,
        // A project network is shared by every environment, so it carries no environment label (spec 2.6).
        labels: acornLabels({
          instanceId: input.instanceId,
          kind: "network",
          projectId: project.id,
          ...(scope === "environment" ? { environmentId: environment.id } : {}),
          networkScope: scope,
        }),
      },
    ],
    volumes,
    secrets,
  });
}
