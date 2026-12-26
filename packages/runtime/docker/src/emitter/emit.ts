import {
  AcornError,
  ERROR_CODES,
  HEALTHCHECK_TIMING_DEFAULTS,
  resolveTlsContext,
  validateDeploymentSpec,
  type DeploymentSpec,
  type EdgeLabeler,
  type EmittedSecrets,
  type ErrorCode,
  type HealthCheckSpec,
  type Issue,
  type NetworkSpec,
  type ResourceLimitsSpec,
  type ServiceSpec,
} from "@neotamia/ntacorn-contracts";
import type { ComposeFile, ComposeService } from "./types";

// DeploymentSpec to Compose (NTA-47, NTA-58, NTA-80). Pure: the same spec, labeler and secrets always
// give the same file. Networks and volumes are external (the runtime owns them) and no port is ever
// published on the host (I11). Secrets (M5-A) come resolved from the runtime: an `env` target goes
// into the service environment (the file reaches Compose on stdin only), a `file` target is a
// top-level `secrets: { <key>: { file } }` on the deployment's tmpfs, mounted at its path.

/** Prefix of the images built locally by the dockerfile builder (naming.ts `builtImageTag`). */
const LOCAL_IMAGE_PREFIX = "acorn.local/";

function fail(code: ErrorCode, message: string, details?: Record<string, string | number | boolean>): never {
  throw new AcornError(code, message, details);
}

function issueCode(issues: readonly Issue[], fallback: ErrorCode): ErrorCode {
  const code = issues[0]?.code;
  return (ERROR_CODES as readonly string[]).includes(code ?? "") ? (code as ErrorCode) : fallback;
}

/**
 * Network the edge reaches a service through: its first network. Also the network named in the
 * edge's ingress label when the service has several, so the runtime attaches the edge to it.
 */
export function edgeNetwork(spec: DeploymentSpec, service: ServiceSpec): NetworkSpec {
  const key = service.networks[0]?.key;
  const network = spec.networks.find(entry => entry.key === key);
  if (!network) return fail("VALIDATION_ERROR", `Service ${service.key} has no network`, { service: service.key });
  return network;
}

/**
 * Pins the image to its digest. A locally built image keeps its tag, unique per deployment: Docker
 * only resolves `@sha256:` against registry digests, which a local build does not have.
 */
function imageOf(service: ServiceSpec): string {
  const { ref, digest } = service.image;
  if (!digest || ref.includes("@") || ref.startsWith(LOCAL_IMAGE_PREFIX)) return ref;
  return `${ref}@${digest}`;
}

function unresolved(service: ServiceSpec, key: string): never {
  // The key is a variable name, never a value nor a reference.
  return fail("SECRET_NOT_FOUND", `Secret ${key} of ${service.key} was not resolved`, {
    service: service.key,
    secret: key,
  });
}

function environmentOf(
  spec: DeploymentSpec,
  service: ServiceSpec,
  secrets: EmittedSecrets | undefined
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const entry of service.env) {
    // M1 specs carry env secrets in the service env, keyed by the variable name (secretRefsOf).
    if ("secretRef" in entry) {
      const value = secrets?.values[entry.name];
      environment[entry.name] = value ?? unresolved(service, entry.name);
    } else environment[entry.name] = entry.value;
  }
  for (const key of service.secrets) {
    const mount = spec.secrets.find(secret => secret.key === key);
    if (mount?.target.kind !== "env") continue;
    environment[mount.target.name] = secrets?.values[key] ?? unresolved(service, key);
  }
  return environment;
}

/** The `file` secrets of a service, mounted from the deployment's tmpfs. */
function secretFilesOf(spec: DeploymentSpec, service: ServiceSpec, secrets: EmittedSecrets | undefined) {
  return service.secrets.flatMap(key => {
    const mount = spec.secrets.find(secret => secret.key === key);
    if (mount?.target.kind !== "file") return [];
    if (secrets?.files[key] === undefined) unresolved(service, key);
    return [{ source: key, target: mount.target.path }];
  });
}

/** Internal ports only, deduplicated and in numeric order. */
function exposeOf(service: ServiceSpec): string[] {
  return [...new Set(service.ports.map(port => port.containerPort))].toSorted((a, b) => a - b).map(String);
}

/** Only `command` checks run inside the container; the runtime probes `http` and `tcp` itself. */
function healthcheckOf(check: HealthCheckSpec | undefined): ComposeService["healthcheck"] {
  if (check?.type !== "command") return undefined;
  return {
    test: ["CMD", ...check.command],
    interval: check.interval ?? HEALTHCHECK_TIMING_DEFAULTS.interval,
    timeout: check.timeout ?? HEALTHCHECK_TIMING_DEFAULTS.timeout,
    start_period: check.startPeriod ?? HEALTHCHECK_TIMING_DEFAULTS.startPeriod,
    retries: check.retries ?? HEALTHCHECK_TIMING_DEFAULTS.retries,
  };
}

/** `deploy.resources.limits`, which the Swarm emitter (NTA-50) reads the same way. */
function deployOf(limits: ResourceLimitsSpec | undefined): ComposeService["deploy"] {
  if (limits?.cpus === undefined && limits?.memoryMb === undefined) return undefined;
  return {
    resources: {
      limits: {
        ...(limits.cpus === undefined ? {} : { cpus: String(limits.cpus) }),
        ...(limits.memoryMb === undefined ? {} : { memory: `${limits.memoryMb}M` }),
      },
    },
  };
}

/** Service labels, plus the edge labels when exposed (I10). Service labels win (Q11). */
function labelsOf(spec: DeploymentSpec, service: ServiceSpec, edge: EdgeLabeler): Record<string, string> {
  if (!service.edge) return { ...service.labels };
  const result = edge.labelsFor({
    service,
    route: service.edge,
    networkName: edgeNetwork(spec, service).name,
    multiNetwork: service.networks.length > 1,
    // Domains carry their effective `tls` (EffectiveConfig.domains): nothing left to inherit.
    tlsContext: resolveTlsContext(service.edge, {}),
  });
  if (!result.ok)
    fail(issueCode(result.error, "VALIDATION_ERROR"), `Edge labels could not be generated for ${service.key}`, {
      service: service.key,
      issues: result.error.length,
      ...(result.error[0] ? { path: result.error[0].path } : {}),
    });
  return { ...result.value, ...service.labels };
}

function serviceOf(
  spec: DeploymentSpec,
  service: ServiceSpec,
  edge: EdgeLabeler,
  secrets: EmittedSecrets | undefined
): ComposeService {
  const environment = environmentOf(spec, service, secrets);
  const secretFiles = secretFilesOf(spec, service, secrets);
  const expose = exposeOf(service);
  const healthcheck = healthcheckOf(service.healthCheck);
  const deploy = deployOf(service.limits);
  return {
    image: imageOf(service),
    ...(service.command ? { command: [...service.command] } : {}),
    ...(Object.keys(environment).length > 0 ? { environment } : {}),
    ...(expose.length > 0 ? { expose } : {}),
    networks: Object.fromEntries(
      service.networks.map(entry => [entry.key, entry.aliases.length > 0 ? { aliases: [...entry.aliases] } : {}])
    ),
    ...(service.volumes.length > 0
      ? {
          volumes: service.volumes.map(entry => ({
            type: "volume" as const,
            source: entry.key,
            target: entry.mountPath,
          })),
        }
      : {}),
    ...(secretFiles.length > 0 ? { secrets: secretFiles } : {}),
    ...(healthcheck ? { healthcheck } : {}),
    ...(deploy ? { deploy } : {}),
    restart: service.restart,
    labels: labelsOf(spec, service, edge),
  };
}

/** Builds the Compose file of a deployment. Throws an AcornError on an invalid or unsupported spec. */
export function emitCompose(
  spec: DeploymentSpec,
  options: { edge: EdgeLabeler; secrets?: EmittedSecrets | undefined }
): ComposeFile {
  const issues = validateDeploymentSpec(spec);
  if (issues.length > 0)
    fail(issueCode(issues, "VALIDATION_ERROR"), "Invalid deployment spec", {
      issues: issues.length,
      path: issues[0]?.path ?? "",
    });
  const files = spec.secrets.flatMap(secret => {
    const file = options.secrets?.files[secret.key];
    return secret.target.kind === "file" && file !== undefined ? [[secret.key, { file }] as const] : [];
  });
  return {
    name: spec.runtimeProject,
    services: Object.fromEntries(
      spec.services.map(service => [service.key, serviceOf(spec, service, options.edge, options.secrets)])
    ),
    networks: Object.fromEntries(
      spec.networks.map(network => [network.key, { external: true as const, name: network.name }])
    ),
    ...(spec.volumes.length > 0
      ? {
          volumes: Object.fromEntries(
            spec.volumes.map(volume => [volume.key, { external: true as const, name: volume.name }])
          ),
        }
      : {}),
    ...(files.length > 0 ? { secrets: Object.fromEntries(files) } : {}),
  };
}
