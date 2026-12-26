import { Type, type Static } from "typebox";
import {
  DeploymentStrategySchema,
  EnvKeySchema,
  IdSchema,
  ImageRefSchema,
  NetworkScopeSchema,
  ResourceTypeSchema,
  RestartPolicySchema,
  SecretRefSchema,
  SlugSchema,
  issue,
  pointer,
  type Issue,
} from "./common";
import { EdgeRouteSpecSchema, validateRedirects } from "./edge";
import { runtimeProjectName } from "./naming";

// DeploymentSpec (NTA-60): executable, runtime- and edge-neutral description of what to run.
// Derived only by project-config's deriveDeploymentSpec (I16), stored once per deployment (I6).

export const EnvEntrySchema = Type.Union([
  Type.Object({ name: EnvKeySchema, value: Type.String() }, { additionalProperties: false }),
  // Resolved at apply time, never written in clear.
  Type.Object({ name: EnvKeySchema, secretRef: SecretRefSchema }, { additionalProperties: false }),
]);
export type EnvEntry = Static<typeof EnvEntrySchema>;

export const HEALTHCHECK_TIMING_DEFAULTS = { interval: "10s", timeout: "5s", startPeriod: "10s", retries: 3 } as const;
const Timing = {
  interval: Type.Optional(Type.String({ format: "duration", default: HEALTHCHECK_TIMING_DEFAULTS.interval })),
  timeout: Type.Optional(Type.String({ format: "duration", default: HEALTHCHECK_TIMING_DEFAULTS.timeout })),
  startPeriod: Type.Optional(Type.String({ format: "duration", default: HEALTHCHECK_TIMING_DEFAULTS.startPeriod })),
  retries: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, default: HEALTHCHECK_TIMING_DEFAULTS.retries })),
};
const PortNumber = Type.Integer({ minimum: 1, maximum: 65535 });

/** Timing fields are optional; Value.Default (parseWith) fills 10s / 5s / 10s / 3. */
export const HealthCheckSpecSchema = Type.Union([
  Type.Object(
    {
      type: Type.Literal("http"),
      path: Type.String({ pattern: "^/" }),
      port: Type.Optional(PortNumber),
      expectStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
      ...Timing,
    },
    { additionalProperties: false }
  ),
  Type.Object({ type: Type.Literal("tcp"), port: PortNumber, ...Timing }, { additionalProperties: false }),
  Type.Object(
    { type: Type.Literal("command"), command: Type.Array(Type.String(), { minItems: 1 }), ...Timing },
    { additionalProperties: false }
  ),
]);
export type HealthCheckSpec = Static<typeof HealthCheckSpecSchema>;

/** CPU and memory limits. NTA-60 calls it "ResourceSpec": renamed (spec annex A). */
export const ResourceLimitsSpecSchema = Type.Object(
  {
    cpus: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    memoryMb: Type.Optional(Type.Integer({ minimum: 16 })),
  },
  { additionalProperties: false }
);
export type ResourceLimitsSpec = Static<typeof ResourceLimitsSpecSchema>;

export const PortSchema = Type.Object(
  { name: SlugSchema, containerPort: PortNumber, protocol: Type.Enum(["http", "tcp"]) },
  { additionalProperties: false }
);
export type Port = Static<typeof PortSchema>;

const Labels = Type.Record(Type.String(), Type.String());

/** Always external: created and removed by the runtime, never by Compose. */
export const NetworkSpecSchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    scope: NetworkScopeSchema,
    labels: Labels,
  },
  { additionalProperties: false }
);
export type NetworkSpec = Static<typeof NetworkSpecSchema>;

export const VolumeRetentionSchema = Type.Enum(["retain", "delete"]);
export type VolumeRetention = Static<typeof VolumeRetentionSchema>;

export const VolumeSpecSchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    retention: VolumeRetentionSchema,
    labels: Labels,
  },
  { additionalProperties: false }
);
export type VolumeSpec = Static<typeof VolumeSpecSchema>;

/** Absolute path a secret file is mounted at (M5-A), no `..` segment. */
export const SecretMountPathSchema = Type.String({ pattern: "^(?!.*(^|/)\\.\\.(/|$))/[^\\0]*$", maxLength: 1024 });

/**
 * A secret of the deployment (NTA-49, NTA-57): a reference, never the value, resolved at apply time
 * (M5-A). From M5 on, project-config derives one per secret variable, keyed by the variable name,
 * whatever its target; `ServiceSpec.secrets` lists the keys a service receives.
 */
export const SecretMountSpecSchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    secretRef: SecretRefSchema,
    target: Type.Union([
      Type.Object(
        { kind: Type.Literal("file"), path: Type.String({ pattern: "^/" }) },
        { additionalProperties: false }
      ),
      Type.Object({ kind: Type.Literal("env"), name: EnvKeySchema }, { additionalProperties: false }),
    ]),
  },
  { additionalProperties: false }
);
export type SecretMountSpec = Static<typeof SecretMountSpecSchema>;

export const ServiceSpecSchema = Type.Object(
  {
    /** Compose service name. */
    key: SlugSchema,
    image: Type.Object({ ref: ImageRefSchema, digest: Type.Optional(Type.String()) }, { additionalProperties: false }),
    command: Type.Optional(Type.Array(Type.String())),
    /** Sorted by name, platform ACORN_* variables included. */
    env: Type.Array(EnvEntrySchema),
    /** Internal ports, never published on the host in M1 (I11). */
    ports: Type.Array(PortSchema),
    networks: Type.Array(
      Type.Object(
        { key: Type.String({ minLength: 1 }), aliases: Type.Array(Type.String()) },
        { additionalProperties: false }
      ),
      { minItems: 1 }
    ),
    volumes: Type.Array(
      Type.Object(
        { key: Type.String({ minLength: 1 }), mountPath: Type.String({ pattern: "^/" }) },
        { additionalProperties: false }
      )
    ),
    /** Keys of DeploymentSpec.secrets. */
    secrets: Type.Array(Type.String()),
    healthCheck: Type.Optional(HealthCheckSpecSchema),
    limits: Type.Optional(ResourceLimitsSpecSchema),
    restart: RestartPolicySchema,
    /** Present if and only if the resource is exposed (I10). */
    edge: Type.Optional(EdgeRouteSpecSchema),
    /** acorn labels plus user labels, edge labels excluded (the emitter adds them). */
    labels: Labels,
  },
  { additionalProperties: false }
);
export type ServiceSpec = Static<typeof ServiceSpecSchema>;

export const DeploymentSpecSchema = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    instanceId: IdSchema,
    deploymentId: IdSchema,
    revision: Type.Integer({ minimum: 1 }),
    project: Type.Object({ id: IdSchema, slug: SlugSchema }, { additionalProperties: false }),
    environment: Type.Object(
      { id: IdSchema, slug: SlugSchema, kind: Type.Enum(["permanent", "preview"]) },
      { additionalProperties: false }
    ),
    resource: Type.Object(
      { id: IdSchema, slug: SlugSchema, type: ResourceTypeSchema },
      { additionalProperties: false }
    ),
    strategy: DeploymentStrategySchema,
    /** "acorn-r-<hex(resourceId)>" (naming.ts). */
    runtimeProject: Type.String(),
    services: Type.Array(ServiceSpecSchema, { minItems: 1 }),
    networks: Type.Array(NetworkSpecSchema, { minItems: 1 }),
    volumes: Type.Array(VolumeSpecSchema),
    secrets: Type.Array(SecretMountSpecSchema),
  },
  { additionalProperties: false }
);
export type DeploymentSpec = Static<typeof DeploymentSpecSchema>;

function duplicates(keys: string[], base: string, issues: Issue[]): Set<string> {
  const seen = new Set<string>();
  keys.forEach((key, index) => {
    if (seen.has(key)) issues.push(issue(pointer(base, index, "key"), "VALIDATION_ERROR", `Duplicate key "${key}"`));
    seen.add(key);
  });
  return seen;
}

/** Internal references, key uniqueness, edge consistency and the runtime project name. */
export function validateDeploymentSpec(spec: DeploymentSpec): Issue[] {
  const issues: Issue[] = [];
  const networks = duplicates(
    spec.networks.map(entry => entry.key),
    "networks",
    issues
  );
  const volumes = duplicates(
    spec.volumes.map(entry => entry.key),
    "volumes",
    issues
  );
  const secrets = duplicates(
    spec.secrets.map(entry => entry.key),
    "secrets",
    issues
  );
  duplicates(
    spec.services.map(entry => entry.key),
    "services",
    issues
  );
  if (spec.runtimeProject !== runtimeProjectName(spec.resource.id))
    issues.push(issue("/runtimeProject", "VALIDATION_ERROR", "runtimeProject must derive from the resource id"));
  spec.services.forEach((service, index) => {
    service.networks.forEach((entry, at) => {
      if (!networks.has(entry.key))
        issues.push(
          issue(pointer("services", index, "networks", at, "key"), "VALIDATION_ERROR", "Unknown network key")
        );
    });
    service.volumes.forEach((entry, at) => {
      if (!volumes.has(entry.key))
        issues.push(issue(pointer("services", index, "volumes", at, "key"), "VALIDATION_ERROR", "Unknown volume key"));
    });
    service.secrets.forEach((key, at) => {
      if (!secrets.has(key))
        issues.push(issue(pointer("services", index, "secrets", at), "VALIDATION_ERROR", "Unknown secret key"));
    });
    if (service.edge) {
      const port = service.edge.servicePort;
      if (!service.ports.some(entry => entry.containerPort === port && entry.protocol === "http"))
        issues.push(
          issue(
            pointer("services", index, "edge", "servicePort"),
            "VALIDATION_ERROR",
            "Edge port must be an http port of the service"
          )
        );
      for (const entry of validateRedirects(service.edge))
        issues.push({ ...entry, path: `${pointer("services", index, "edge")}${entry.path}` });
    }
  });
  return issues;
}
