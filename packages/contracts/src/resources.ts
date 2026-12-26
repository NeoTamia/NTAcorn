import { Type, type Static } from "typebox";
import {
  DeploymentStrategySchema,
  GitSourceSchema,
  IdSchema,
  ImageRefSchema,
  RestartPolicySchema,
  SlugSchema,
  issue,
  pointer,
  type Issue,
} from "./common";
import { HealthCheckSpecSchema, PortSchema, ResourceLimitsSpecSchema, VolumeRetentionSchema } from "./deployment-spec";
import { BasicAuthSchema } from "./edge";
import { validateCustomEdgeLabels } from "./edge-labels";
import { PaasBuildSchema } from "./paas";

// ResourceSpec (NTA-79): the desired configuration of a resource. An extensible discriminated union:
// adding a resource type means adding a member. Variables and domains live in their own tables and
// are not part of the spec.

export {
  DATABASE_ENGINES_EXECUTABLE,
  RESOURCE_TYPES,
  RESOURCE_TYPES_EXECUTABLE,
  RESOURCE_TYPES_EXECUTABLE_M1,
  ResourceTypeSchema,
  type ResourceType,
} from "./common";

export const ResourceSourceSchema = Type.Union([
  Type.Object({ kind: Type.Literal("image"), image: ImageRefSchema }, { additionalProperties: false }),
  // Without `build`, paas.yaml of the repository decides, else a dockerfile build of "./Dockerfile".
  Type.Object(
    { kind: Type.Literal("git"), repository: GitSourceSchema, build: Type.Optional(PaasBuildSchema) },
    { additionalProperties: false }
  ),
]);
export type ResourceSource = Static<typeof ResourceSourceSchema>;

export const ResourceVolumeSchema = Type.Object(
  {
    name: SlugSchema,
    mountPath: Type.String({ pattern: "^/" }),
    /** Default: retain for permanent environments and database/cache types, delete for previews. */
    retention: Type.Optional(VolumeRetentionSchema),
  },
  { additionalProperties: false }
);
export type ResourceVolume = Static<typeof ResourceVolumeSchema>;

/** Reference to another resource of the same environment. Schema only in M1. */
export const ResourceBindingSchema = Type.Object(
  { resourceId: IdSchema, alias: Type.Optional(SlugSchema) },
  { additionalProperties: false }
);
export type ResourceBinding = Static<typeof ResourceBindingSchema>;

export const HttpExposureSchema = Type.Object(
  {
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    basicAuth: Type.Optional(BasicAuthSchema),
    customLabels: Type.Optional(Type.Record(Type.String(), Type.String())),
  },
  { additionalProperties: false }
);
export type HttpExposure = Static<typeof HttpExposureSchema>;

const Common = {
  source: ResourceSourceSchema,
  command: Type.Optional(Type.Array(Type.String())),
  ports: Type.Optional(Type.Array(PortSchema)),
  volumes: Type.Optional(Type.Array(ResourceVolumeSchema)),
  healthCheck: Type.Optional(HealthCheckSpecSchema),
  limits: Type.Optional(ResourceLimitsSpecSchema),
  restart: Type.Optional(RestartPolicySchema),
  strategy: Type.Optional(DeploymentStrategySchema),
  bindings: Type.Optional(Type.Array(ResourceBindingSchema)),
  /** User labels (not Caddy ones). */
  labels: Type.Optional(Type.Record(Type.String(), Type.String())),
};
/** Only an exposed resource gets domains and edge labels (I10). */
const Exposure = {
  exposure: Type.Optional(Type.Object({ http: HttpExposureSchema }, { additionalProperties: false })),
};

export const ApplicationResourceSchema = Type.Object(
  { type: Type.Literal("application"), ...Common, ...Exposure },
  { additionalProperties: false }
);
export const ContainerResourceSchema = Type.Object(
  { type: Type.Literal("container"), ...Common, ...Exposure },
  { additionalProperties: false }
);
/** Never exposed. */
export const WorkerResourceSchema = Type.Object(
  { type: Type.Literal("worker"), ...Common },
  { additionalProperties: false }
);
export const CronResourceSchema = Type.Object(
  {
    type: Type.Literal("cron"),
    ...Common,
    schedule: Type.String({ minLength: 1 }),
    timezone: Type.Optional(Type.String({ minLength: 1 })),
    concurrency: Type.Optional(Type.Enum(["forbid", "allow", "replace"])),
  },
  { additionalProperties: false }
);
export const DatabaseResourceSchema = Type.Object(
  {
    type: Type.Literal("database"),
    engine: Type.Enum(["postgres", "mysql", "mariadb", "mongodb"]),
    version: Type.String({ minLength: 1 }),
    volumes: Common.volumes,
    limits: Common.limits,
  },
  { additionalProperties: false }
);
export const CacheResourceSchema = Type.Object(
  {
    type: Type.Literal("cache"),
    engine: Type.Enum(["redis", "valkey"]),
    version: Type.String({ minLength: 1 }),
    limits: Common.limits,
  },
  { additionalProperties: false }
);

export const ResourceSpecSchema = Type.Union([
  ApplicationResourceSchema,
  DatabaseResourceSchema,
  CacheResourceSchema,
  WorkerResourceSchema,
  CronResourceSchema,
  ContainerResourceSchema,
]);
export type ResourceSpec = Static<typeof ResourceSpecSchema>;
export type ApplicationResource = Static<typeof ApplicationResourceSchema>;
export type ContainerResource = Static<typeof ContainerResourceSchema>;
export type WorkerResource = Static<typeof WorkerResourceSchema>;
export type CronResource = Static<typeof CronResourceSchema>;
export type DatabaseResource = Static<typeof DatabaseResourceSchema>;
export type CacheResource = Static<typeof CacheResourceSchema>;
export type ExposableResource = ApplicationResource | ContainerResource;

export function isExposable(spec: ResourceSpec): spec is ExposableResource {
  return spec.type === "application" || spec.type === "container";
}
/** True when the resource is routed by the edge (I10). */
export function isExposed(spec: ResourceSpec): boolean {
  return isExposable(spec) && spec.exposure?.http !== undefined;
}

function unique(names: string[], base: string, issues: Issue[]): void {
  const seen = new Set<string>();
  names.forEach((name, index) => {
    if (seen.has(name))
      issues.push(issue(pointer(base, index, "name"), "VALIDATION_ERROR", `Duplicate name "${name}"`));
    seen.add(name);
  });
}

/** Cross-field rules: unique port and volume names, exposed port declared as http when ports are listed. */
export function validateResourceSpec(spec: ResourceSpec): Issue[] {
  const issues: Issue[] = [];
  if ("ports" in spec && spec.ports)
    unique(
      spec.ports.map(port => port.name),
      "ports",
      issues
    );
  if ("volumes" in spec && spec.volumes) {
    unique(
      spec.volumes.map(volume => volume.name),
      "volumes",
      issues
    );
    const paths = new Set<string>();
    spec.volumes.forEach((volume, index) => {
      if (paths.has(volume.mountPath))
        issues.push(issue(pointer("volumes", index, "mountPath"), "VALIDATION_ERROR", "Duplicate mount path"));
      paths.add(volume.mountPath);
    });
  }
  if (isExposable(spec) && spec.exposure && spec.ports?.length) {
    const port = spec.exposure.http.port;
    if (!spec.ports.some(entry => entry.containerPort === port && entry.protocol === "http"))
      issues.push(issue("/exposure/http/port", "VALIDATION_ERROR", "Exposed port must be a declared http port"));
  }
  // Refused here, before any deployment, so that no label Caddy cannot load reaches the edge (M12).
  if (isExposable(spec) && spec.exposure?.http.customLabels)
    issues.push(...validateCustomEdgeLabels(spec.exposure.http.customLabels, ["exposure", "http", "customLabels"]));
  return issues;
}

// Database resources (M5-J): the official image of the engine, a retained volume, never exposed.

/** Where the official postgres image keeps its cluster: the default volume of a postgres resource. */
export const POSTGRES_DATA_PATH = "/var/lib/postgresql/data";
/** PGDATA below the volume root, so that `lost+found` of a fresh volume never blocks `initdb`. */
export const POSTGRES_PGDATA = `${POSTGRES_DATA_PATH}/pgdata`;
export const POSTGRES_PORT = 5432;

/** True for a database resource whose engine the pipeline deploys (DATABASE_ENGINES_EXECUTABLE). */
export function isExecutableDatabase(spec: ResourceSpec): spec is DatabaseResource & { engine: "postgres" } {
  return spec.type === "database" && spec.engine === "postgres";
}

/** Superuser and database the official image creates, used by bindings and backups (M5-J). */
export const POSTGRES_USER = "postgres";
export const POSTGRES_DATABASE = "postgres";
/**
 * Secret resource variables of a postgres database, generated when it is created (lot AD): the
 * superuser password the official image initializes with, and the connection URL a binding injects
 * into the resources bound to it (NTA-83), both encrypted like any builtin secret.
 */
export const DATABASE_PASSWORD_VARIABLE = "POSTGRES_PASSWORD";
export const DATABASE_URL_VARIABLE = "DATABASE_URL";

/**
 * Official postgres images pinned by digest (multi-arch index), one release per supported major.
 * A version naming a major (`17`) or its pinned release (`17.12`) runs the pinned image; any other
 * release (`17.2`) runs the tag the user chose, unpinned.
 */
export const POSTGRES_IMAGES: Readonly<Record<string, string>> = {
  "16": "postgres:16.16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084",
  "17": "postgres:17.12@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57",
  "18": "postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc",
};

/** Major of a postgres version (`17.2` gives `17`). */
export const postgresMajor = (version: string): string => version.split(".")[0] ?? version;

/** The pinned image of a postgres version, else `postgres:<version>` (see POSTGRES_IMAGES). */
export function postgresImage(version: string): string {
  const pinned = POSTGRES_IMAGES[postgresMajor(version)];
  if (pinned && (version === postgresMajor(version) || pinned.startsWith(`postgres:${version}@`))) return pinned;
  return `postgres:${version}`;
}

/**
 * Image of a database resource: the official image at the version of the spec (`17`, `17.2`),
 * pinned by digest for the releases of POSTGRES_IMAGES; the spec version stays what the user chose.
 */
export function databaseImage(spec: DatabaseResource): string {
  return spec.engine === "postgres" ? postgresImage(spec.version) : `${spec.engine}:${spec.version}`;
}
