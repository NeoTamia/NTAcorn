import { Type, type Static } from "typebox";
import {
  DeploymentStrategySchema,
  GitSourceSchema,
  IdSchema,
  ImageRefSchema,
  SlugSchema,
  TimestampStringSchema,
} from "./common";
import { ResourceLimitsSpecSchema } from "./deployment-spec";
import { TlsDefaultsSchema } from "./edge";
import { ErrorCodeSchema } from "./errors";
import { NetworkDefaultsSchema } from "./network";

// Domain model (NTA-79): Instance > Project > Environment > Resource > Deployment.

export const InstanceDefaultsSchema = Type.Object(
  {
    network: NetworkDefaultsSchema,
    tls: TlsDefaultsSchema,
    limits: Type.Optional(ResourceLimitsSpecSchema),
    strategy: DeploymentStrategySchema,
  },
  { additionalProperties: false }
);
export type InstanceDefaults = Static<typeof InstanceDefaultsSchema>;

export const DEFAULT_INSTANCE_DEFAULTS: InstanceDefaults = {
  network: { scope: "environment" },
  tls: { strategy: "auto_http01" },
  strategy: "recreate",
};

/** Everything optional: absent fields inherit from the instance. */
export const ProjectDefaultsSchema = Type.Partial(InstanceDefaultsSchema, { additionalProperties: false });
export type ProjectDefaults = Static<typeof ProjectDefaultsSchema>;
/** No network scope per environment (NTA-80). */
export const EnvironmentDefaultsSchema = Type.Omit(ProjectDefaultsSchema, ["network"], { additionalProperties: false });
export type EnvironmentDefaults = Static<typeof EnvironmentDefaultsSchema>;

export const InstanceSettingsSchema = Type.Object(
  {
    /** Generated at install time, present in every Docker label (I13). */
    instanceId: IdSchema,
    baseDomain: Type.String({ format: "hostname" }),
    previewDomain: Type.Optional(Type.String({ format: "hostname" })),
    defaults: InstanceDefaultsSchema,
  },
  { additionalProperties: false }
);
export type InstanceSettings = Static<typeof InstanceSettingsSchema>;

export const LifecycleStatusSchema = Type.Enum(["active", "deleting"]);
export type LifecycleStatus = Static<typeof LifecycleStatusSchema>;

const Name = Type.String({ minLength: 1, maxLength: 100 });

export const ProjectSpecSchema = Type.Object(
  {
    slug: SlugSchema,
    name: Name,
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    defaults: Type.Optional(ProjectDefaultsSchema),
    source: Type.Optional(GitSourceSchema),
  },
  { additionalProperties: false }
);
export type ProjectSpec = Static<typeof ProjectSpecSchema>;

export const EnvironmentKindSchema = Type.Enum(["permanent", "preview"]);
export type EnvironmentKind = Static<typeof EnvironmentKindSchema>;

/** Pull request a preview environment belongs to (M3). */
export const PreviewInfoSchema = Type.Object(
  { pullRequest: Type.Integer({ minimum: 1 }), ref: Type.String({ minLength: 1 }), sha: Type.String({ minLength: 7 }) },
  { additionalProperties: false }
);
export type PreviewInfo = Static<typeof PreviewInfoSchema>;

export const EnvironmentSpecSchema = Type.Object(
  {
    slug: SlugSchema,
    name: Name,
    kind: EnvironmentKindSchema,
    defaults: Type.Optional(EnvironmentDefaultsSchema),
    preview: Type.Optional(PreviewInfoSchema),
  },
  { additionalProperties: false }
);
export type EnvironmentSpec = Static<typeof EnvironmentSpecSchema>;

/** The permanent environment created with every project (I2). */
export const DEFAULT_ENVIRONMENT = { slug: "production", name: "Production", kind: "permanent" } as const;

export const RESOURCE_STATUSES = ["idle", "deploying", "running", "failed", "stopped", "deleting"] as const;
export const ResourceStatusSchema = Type.Enum(RESOURCE_STATUSES);
export type ResourceStatus = Static<typeof ResourceStatusSchema>;

/** Stored status, written by the pipeline only (spec 2.2). Any status can move to deleting. */
export const RESOURCE_TRANSITIONS: Readonly<Record<ResourceStatus, readonly ResourceStatus[]>> = {
  idle: ["deploying", "deleting"],
  deploying: ["running", "failed", "deleting"],
  running: ["deploying", "stopped", "deleting"],
  failed: ["deploying", "deleting"],
  stopped: ["deploying", "deleting"],
  deleting: [],
};

export const DEPLOYMENT_STATUSES = [
  "queued",
  "preparing",
  "building",
  "starting",
  "verifying",
  "active",
  "failed",
  "cancelled",
  "superseded",
  "stopped",
] as const;
export const DeploymentStatusSchema = Type.Enum(DEPLOYMENT_STATUSES);
export type DeploymentStatus = Static<typeof DeploymentStatusSchema>;

/** State machine of a deployment (spec 2.2). Terminal statuses have no successor. */
export const DEPLOYMENT_TRANSITIONS: Readonly<Record<DeploymentStatus, readonly DeploymentStatus[]>> = {
  queued: ["preparing", "cancelled"],
  preparing: ["building", "starting", "cancelled", "failed"],
  building: ["starting", "cancelled", "failed"],
  starting: ["verifying", "failed"],
  verifying: ["active", "failed"],
  active: ["superseded", "stopped"],
  failed: [],
  cancelled: [],
  superseded: [],
  stopped: [],
};

/** Statuses held by at most one deployment per resource (I4). */
export const IN_FLIGHT_STATUSES = [
  "preparing",
  "building",
  "starting",
  "verifying",
] as const satisfies readonly DeploymentStatus[];
export const TERMINAL_STATUSES = [
  "failed",
  "cancelled",
  "superseded",
  "stopped",
] as const satisfies readonly DeploymentStatus[];
export const CANCELLABLE_STATUSES = ["queued", "preparing", "building"] as const satisfies readonly DeploymentStatus[];

export function canTransition(from: DeploymentStatus, to: DeploymentStatus): boolean {
  return DEPLOYMENT_TRANSITIONS[from].includes(to);
}
export function canTransitionResource(from: ResourceStatus, to: ResourceStatus): boolean {
  return RESOURCE_TRANSITIONS[from].includes(to);
}
export function isTerminal(status: DeploymentStatus): boolean {
  return (TERMINAL_STATUSES as readonly DeploymentStatus[]).includes(status);
}
export function isInFlight(status: DeploymentStatus): boolean {
  return (IN_FLIGHT_STATUSES as readonly DeploymentStatus[]).includes(status);
}

export const DeploymentTriggerSchema = Type.Enum([
  "manual",
  "cli",
  "api",
  "redeploy",
  "rollback",
  "git_push",
  "pull_request",
  // M3: a tag trigger (NTA-21).
  "git_tag",
]);
export type DeploymentTrigger = Static<typeof DeploymentTriggerSchema>;

/** What a deployment starts from, frozen when it is queued. */
export const DeploymentSourceRefSchema = Type.Union([
  Type.Object({ kind: Type.Literal("image"), image: ImageRefSchema }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal("git"),
      url: Type.String({ minLength: 1 }),
      /**
       * Branch, tag or commit to build. A Git trigger gives the full ref it matched
       * (`refs/heads/main`, `refs/tags/v1.0.0`, `refs/pull/3/head`).
       */
      ref: Type.Optional(Type.String({ minLength: 1 })),
      /** The exact commit a Git trigger decided on (I35): fetched instead of `ref` when set. */
      commitSha: Type.Optional(Type.String({ minLength: 7 })),
    },
    { additionalProperties: false }
  ),
]);
export type DeploymentSourceRef = Static<typeof DeploymentSourceRefSchema>;

/** Image produced or referenced by a deployment. A value object, not a grouping level (NTA-79). */
export const ArtifactSchema = Type.Object(
  {
    imageRef: ImageRefSchema,
    imageDigest: Type.Optional(Type.String({ pattern: "^sha256:[0-9a-f]{64}$" })),
    builtAt: Type.Optional(TimestampStringSchema),
  },
  { additionalProperties: false }
);
export type Artifact = Static<typeof ArtifactSchema>;

export const PIPELINE_STEPS = [
  "claim",
  "fetch",
  "resolve",
  "build",
  "snapshot",
  // M5: resolves and freezes the secrets of the spec (M5-B), then seeds a preview database (M5-K).
  "secrets",
  "seed",
  "apply",
  "verify",
  "activate",
] as const;
export const PipelineStepSchema = Type.Enum(PIPELINE_STEPS);
export type PipelineStep = Static<typeof PipelineStepSchema>;

export const DeploymentErrorSchema = Type.Object(
  {
    code: ErrorCodeSchema,
    /** Safe, user-facing message. Never raw tool output that could carry secrets. */
    message: Type.String({ maxLength: 2000 }),
    step: Type.Optional(PipelineStepSchema),
    details: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
  },
  { additionalProperties: false }
);
export type DeploymentError = Static<typeof DeploymentErrorSchema>;
