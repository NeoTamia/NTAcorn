import { Type, type Static } from "typebox";
import { DeploymentStrategySchema, NetworkScopeSchema } from "./common";
import { EnvEntrySchema, ResourceLimitsSpecSchema } from "./deployment-spec";
import { DomainAttachmentSchema, TlsDefaultsSchema } from "./edge";
import { ResourceSpecSchema } from "./resources";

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
    /** JSON pointer of each leaf field to its source. */
    sources: Type.Record(Type.String(), FieldSourceSchema),
    conflicts: Type.Array(ConfigConflictSchema),
  },
  { additionalProperties: false }
);
export type EffectiveConfig = Static<typeof EffectiveConfigSchema>;
