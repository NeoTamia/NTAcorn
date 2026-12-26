import { Type, type Static } from "typebox";
import {
  DeploymentStrategySchema,
  EnvKeySchema,
  IdSchema,
  NetworkScopeSchema,
  SecretRefSchema,
  type Issue,
  type SecretRef,
} from "./common";
import type { Artifact, EnvironmentDefaults, EnvironmentKind, InstanceSettings, ProjectDefaults } from "./domain";
import type { PaasConfigV1 } from "./paas";
import { EnvEntrySchema, ResourceLimitsSpecSchema, SecretMountPathSchema } from "./deployment-spec";
import { DomainAttachmentSchema, TlsDefaultsSchema, type DomainAttachment } from "./edge";
import { ResourceSpecSchema, type ResourceSpec } from "./resources";

// Effective configuration and provenance (spec 2.4, NTA-5, NTA-8). No silent override: every leaf
// field knows where its value came from, and two competing values produce a ConfigConflict.

export const InheritanceLevelSchema = Type.Enum(["environment", "project", "instance"]);
export type InheritanceLevel = Static<typeof InheritanceLevelSchema>;

export const FieldSourceSchema = Type.Union([
  /** paas.yaml, `path` being the JSON pointer inside the file. */
  Type.Object({ kind: Type.Literal("file"), path: Type.String() }, { additionalProperties: false }),
  /** Value entered through the API or UI at the resource level. */
  Type.Object({ kind: Type.Literal("ui") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("inherited"), level: InheritanceLevelSchema }, { additionalProperties: false }),
  /** Default coded in the contracts. */
  Type.Object({ kind: Type.Literal("default") }, { additionalProperties: false }),
]);
export type FieldSource = Static<typeof FieldSourceSchema>;

/**
 * Per-field precedence (configFieldMeta, owned by project-config). v1 rule (NTA-8): `build` and
 * `services` come from the file, everything else from the UI.
 */
export const FieldPrecedenceSchema = Type.Enum(["file", "ui", "merge", "ui-with-file-defaults"]);
export type FieldPrecedence = Static<typeof FieldPrecedenceSchema>;
/** JSON pointer (or pointer prefix) of an EffectiveConfig field to its precedence. */
export type ConfigFieldMeta = Readonly<Record<string, FieldPrecedence>>;

export const ConfigConflictSchema = Type.Object(
  {
    /** JSON pointer of the field in the effective configuration. */
    path: Type.String(),
    precedence: FieldPrecedenceSchema,
    chosen: FieldSourceSchema,
    discarded: Type.Array(FieldSourceSchema, { minItems: 1 }),
    message: Type.String(),
  },
  { additionalProperties: false }
);
export type ConfigConflict = Static<typeof ConfigConflictSchema>;

/**
 * A binding of the resource to another resource of its environment, resolved (NTA-83). The
 * deployment gets `<prefix>_HOST` (and `<prefix>_PORT` when the target has a port).
 */
export const ResolvedBindingSchema = Type.Object(
  {
    resourceId: IdSchema,
    /** Variable prefix: the binding alias, else the target slug, upper-cased with `-` as `_`. */
    prefix: EnvKeySchema,
    /** Internal network alias of the target, `<resource>.<environment>`. */
    host: Type.String({ minLength: 1 }),
    /** Exposed port of the target, else its first declared port, else its engine default. */
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    /**
     * M5-J: secrets the binding gives as environment variables, such as the `DATABASE_URL` of a
     * postgres target (a reference to the target's own secret variable). Absent without any.
     */
    secrets: Type.Optional(
      Type.Array(Type.Object({ name: EnvKeySchema, secretRef: SecretRefSchema }, { additionalProperties: false }))
    ),
  },
  { additionalProperties: false }
);
export type ResolvedBinding = Static<typeof ResolvedBindingSchema>;

/**
 * Configuration a deployment runs with, frozen at the resolve step (I6). Stored as JSONB: no dates.
 * Secret variables are references, never clear values (Q8).
 */
export const EffectiveConfigSchema = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    /** Resource spec after merging paas.yaml and the API values. */
    resource: ResourceSpecSchema,
    networkScope: NetworkScopeSchema,
    strategy: DeploymentStrategySchema,
    limits: Type.Optional(ResourceLimitsSpecSchema),
    /** TLS defaults resolved from environment, project and instance. */
    tls: TlsDefaultsSchema,
    /** Domains with their effective `tls`, the platform hostname included. Empty if not exposed. */
    domains: Type.Array(DomainAttachmentSchema),
    /** User variables, environment then resource level, sorted by name. ACORN_* are added later. */
    variables: Type.Array(EnvEntrySchema),
    /**
     * M5-A: secret variables mounted as files, by variable name, sorted. The others are given as
     * environment variables. Absent when there is none.
     */
    secretMounts: Type.Optional(
      Type.Array(Type.Object({ name: EnvKeySchema, path: SecretMountPathSchema }, { additionalProperties: false }))
    ),
    /** Bindings to other resources, sorted by prefix. Absent when the resource has none. */
    bindings: Type.Optional(Type.Array(ResolvedBindingSchema)),
    /** JSON pointer of each leaf field to its source. */
    sources: Type.Record(Type.String(), FieldSourceSchema),
    conflicts: Type.Array(ConfigConflictSchema),
  },
  { additionalProperties: false }
);
export type EffectiveConfig = Static<typeof EffectiveConfigSchema>;

// Inputs and outputs of the configuration engine (project-config), declared here so the pipeline,
// the API and the test fakes share them without depending on each other.

/** A user variable as stored, with the level it was defined at. Secret values stay out of logs. */
export interface ConfigVariable {
  key: string;
  /** Empty for a variable with a `secretRef`. */
  value: string;
  isSecret: boolean;
  level: "environment" | "resource";
  /** M5: a secret held by a secret provider; the variable then has no value of its own. */
  secretRef?: SecretRef | undefined;
  /** M5-A: the secret is mounted as a file there instead of an environment variable. */
  mountPath?: string | undefined;
}

/** Everything the resolve step reads about a resource, loaded by the API from the database. */
export interface DeploymentContext {
  instance: InstanceSettings;
  project: { id: string; slug: string; defaults: ProjectDefaults };
  environment: { id: string; slug: string; kind: EnvironmentKind; defaults: EnvironmentDefaults };
  resource: { id: string; slug: string; spec: ResourceSpec };
  /**
   * Server of the environment (M2). Absent means the local server. Its `baseDomain` replaces the
   * instance one in platform hostnames (M2-F); those are computed by the API when a resource gets
   * exposed and reach the engine through `domains`.
   */
  server?: { id: string; slug: string; kind: "local" | "remote"; baseDomain?: string | undefined } | undefined;
  /** Attached domains, the platform hostname included when the resource is exposed. */
  domains: DomainAttachment[];
  variables: ConfigVariable[];
  /**
   * Resources named by `resource.spec.bindings` that exist, in any environment: the configuration
   * engine refuses a missing target and a target outside the environment. Absent without bindings.
   */
  linkedResources?: LinkedResource[] | undefined;
}

/** A resource another one binds to, as loaded by the API (NTA-83). */
export interface LinkedResource {
  id: string;
  slug: string;
  environmentId: string;
  spec: ResourceSpec;
  /**
   * M5-J: the decrypted connection URL of a postgres target (its DATABASE_URL_VARIABLE), for the
   * apply-time delivery of the binding's secrets only, like the decrypted `variables`. Absent for
   * other targets.
   */
  databaseUrl?: string | undefined;
}

export interface MergeResult {
  config: ResourceSpec;
  sources: Record<string, FieldSource>;
  conflicts: ConfigConflict[];
}

export interface ResolveInput extends DeploymentContext {
  /** paas.yaml of the repository, when the source is Git and the file exists. */
  paas?: PaasConfigV1 | undefined;
}

export interface ResolveResult {
  config: EffectiveConfig;
  /** Non-blocking findings (unmatched paas.yaml services...). */
  warnings: Issue[];
}

export interface DeriveInput {
  config: EffectiveConfig;
  instanceId: string;
  deploymentId: string;
  revision: number;
  project: { id: string; slug: string };
  environment: { id: string; slug: string; kind: EnvironmentKind };
  resource: { id: string; slug: string };
  artifact: Artifact;
  /** Commit built, injected as ACORN_GIT_SHA. */
  gitSha?: string | undefined;
}
