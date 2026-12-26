import { Type, type Static, type StaticDecode } from "typebox";
import {
  DateTimeSchema,
  EnvKeySchema,
  GitSourceSchema,
  HostnameSchema,
  IdSchema,
  IssueSchema,
  ResourceTypeSchema,
  SecretRefSchema,
  SlugSchema,
  issue,
  pointer,
  type Issue,
} from "./common";
import { DeploymentSpecSchema, SecretMountPathSchema } from "./deployment-spec";
import { InstanceAuthSettingsSchema, UpdateInstanceAuthSettingsSchema } from "./auth";
import { EffectiveConfigSchema } from "./config";
import {
  ArtifactSchema,
  DeploymentErrorSchema,
  DeploymentSourceRefSchema,
  DeploymentStatusSchema,
  DeploymentTriggerSchema,
  EnvironmentDefaultsSchema,
  EnvironmentKindSchema,
  InstanceDefaultsSchema,
  LifecycleStatusSchema,
  PreviewInfoSchema,
  ProjectDefaultsSchema,
  ProjectSpecSchema,
  ResourceStatusSchema,
} from "./domain";
import { CertificateStatusSchema, DomainOriginSchema, TlsStrategySchema } from "./edge";
import { PaasConfigV1Schema } from "./paas";
import { ResourceSpecSchema } from "./resources";

// Request and response bodies of API v1 (lot F). Timestamps use DateTimeSchema: ISO strings on the
// wire, Date in code. Lists are wrapped in `{ items }` so pagination can be added without a break.

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });
const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);

/**
 * Keys holding a timestamp in API responses. The API client turns only these into Date objects:
 * Eden's default parseDate would also convert free text such as a variable value "2026-01-01".
 */
export const API_TIMESTAMP_KEYS = [
  "createdAt",
  "updatedAt",
  "expiresAt",
  "queuedAt",
  "startedAt",
  "activatedAt",
  "finishedAt",
  "at",
  "notBefore",
  "notAfter",
  // M2: servers.
  "certificateExpiresAt",
  "lastSeenAt",
  // M3: Git installations.
  "suspendedAt",
  // M4: API tokens and invitations.
  "lastUsedAt",
  "acceptedAt",
  // M5: backup schedules, edge statistics, notification channels.
  "lastRunAt",
  "nextRunAt",
  "hour",
  "lastSentAt",
  "lastFailedAt",
] as const;

// Path parameters.
export const ProjectParamsSchema = Type.Object({ projectId: IdSchema }, strict);
export const EnvironmentParamsSchema = Type.Object({ environmentId: IdSchema }, strict);
export const ResourceParamsSchema = Type.Object({ resourceId: IdSchema }, strict);
export const DomainParamsSchema = Type.Object({ domainId: IdSchema }, strict);
export const DeploymentParamsSchema = Type.Object({ deploymentId: IdSchema }, strict);

/** `If-Match: <specVersion>` required by PATCH /resources/:resourceId. */
export const IfMatchHeadersSchema = Type.Object({ "if-match": Type.String({ pattern: '^"?[0-9]+"?$' }) });

// Instance.
export const InstanceSettingsViewSchema = Type.Object(
  {
    instanceId: IdSchema,
    baseDomain: HostnameSchema,
    previewDomain: Type.Optional(HostnameSchema),
    defaults: InstanceDefaultsSchema,
    /** M4: sign-up and second factor rules (M4-B). Absent from an API older than M4. */
    auth: Type.Optional(InstanceAuthSettingsSchema),
    updatedAt: DateTimeSchema,
  },
  strict
);
export const UpdateInstanceSettingsSchema = Type.Object(
  {
    baseDomain: Type.Optional(HostnameSchema),
    previewDomain: Type.Optional(HostnameSchema),
    defaults: Type.Optional(InstanceDefaultsSchema),
    auth: Type.Optional(UpdateInstanceAuthSettingsSchema),
  },
  { ...strict, minProperties: 1 }
);

// Projects.
/** Tags of a project (M4): short labels such as `team-a` or `pci`, for the ABAC condition `project.tags`. */
export const ProjectTagsSchema = Type.Array(
  Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]*$" }),
  { maxItems: 50, uniqueItems: true }
);

export const ProjectSchema = Type.Object(
  {
    id: IdSchema,
    slug: SlugSchema,
    name: Name,
    description: Type.Optional(Type.String()),
    status: LifecycleStatusSchema,
    defaults: ProjectDefaultsSchema,
    source: Type.Optional(GitSourceSchema),
    /** M4-A: the organization of the project, `default` (DEFAULT_ORGANIZATION_ID) in M4. */
    orgId: Type.Optional(IdSchema),
    /** Labels read by the ABAC condition `project.tags` (spec M4 2). Absent: none. */
    tags: Type.Optional(ProjectTagsSchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export const ProjectListSchema = list(ProjectSchema);
/** Creating a project also creates its `production` environment (I2). */
export const CreateProjectSchema = ProjectSpecSchema;
export const UpdateProjectSchema = Type.Object(
  {
    name: Type.Optional(Name),
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    defaults: Type.Optional(ProjectDefaultsSchema),
    source: Type.Optional(GitSourceSchema),
    /** Replaces every tag of the project; `[]` removes them. */
    tags: Type.Optional(ProjectTagsSchema),
  },
  { ...strict, minProperties: 1 }
);

// Environments.
export const EnvironmentSchema = Type.Object(
  {
    id: IdSchema,
    projectId: IdSchema,
    slug: SlugSchema,
    name: Name,
    kind: EnvironmentKindSchema,
    status: LifecycleStatusSchema,
    defaults: EnvironmentDefaultsSchema,
    preview: Type.Optional(PreviewInfoSchema),
    expiresAt: Type.Optional(DateTimeSchema),
    /** Server the environment deploys to (M2, I20). Always set by the API; optional for M1 clients. */
    serverId: Type.Optional(IdSchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export const EnvironmentListSchema = list(EnvironmentSchema);
/** Previews are created by the Git integration (M3), so the API only creates permanent environments. */
export const CreateEnvironmentSchema = Type.Object(
  {
    slug: SlugSchema,
    name: Name,
    defaults: Type.Optional(EnvironmentDefaultsSchema),
    /** Server to deploy to (M2). Absent: the local server. */
    serverId: Type.Optional(IdSchema),
  },
  strict
);
export const UpdateEnvironmentSchema = Type.Object(
  {
    name: Type.Optional(Name),
    defaults: Type.Optional(EnvironmentDefaultsSchema),
    /** Moves the environment (M2): refused while it has deployments (I20) or splits a project network (I21). */
    serverId: Type.Optional(IdSchema),
  },
  { ...strict, minProperties: 1 }
);

// Resources.
export const ResourceSchema = Type.Object(
  {
    id: IdSchema,
    environmentId: IdSchema,
    slug: SlugSchema,
    name: Name,
    type: ResourceTypeSchema,
    status: ResourceStatusSchema,
    spec: ResourceSpecSchema,
    specVersion: Type.Integer({ minimum: 1 }),
    lastRevision: Type.Integer({ minimum: 0 }),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export const ResourceListSchema = list(ResourceSchema);
export const CreateResourceSchema = Type.Object({ slug: SlugSchema, name: Name, spec: ResourceSpecSchema }, strict);
export const UpdateResourceSchema = Type.Object(
  { name: Type.Optional(Name), spec: Type.Optional(ResourceSpecSchema) },
  { ...strict, minProperties: 1 }
);

// Variables.
/**
 * Profile of an environment variable (M3, NTA-25): `preview` variables apply over the `default`
 * ones in the preview environments created from a template environment.
 */
export const VariableProfileSchema = Type.Enum(["default", "preview"]);
export type VariableProfile = Static<typeof VariableProfileSchema>;
/**
 * `?profile=` of GET and PUT /environments/:environmentId/variables. Absent: `default`. `preview`
 * is accepted on the template environment of the project's preview policy only.
 */
export const VariablesQuerySchema = Type.Object({ profile: Type.Optional(VariableProfileSchema) }, strict);
export type VariablesQuery = Static<typeof VariablesQuerySchema>;

export const VariableInputSchema = Type.Object(
  {
    key: EnvKeySchema,
    /**
     * Required, except for a secret that already exists at this level with the same key: an absent
     * value keeps the stored one, since the API never returns secret values.
     */
    value: Type.Optional(Type.String({ maxLength: 65_536 })),
    isSecret: Type.Optional(Type.Boolean({ default: false })),
    /**
     * M5: a secret held by a secret provider instead of a value (`provider` is the id of a
     * SecretProviderConfig, or BUILTIN_SECRET_PROVIDER). Makes it a secret; `value` must be absent.
     */
    secretRef: Type.Optional(SecretRefSchema),
    /**
     * M5-A: mounts the secret as a file at this absolute path (tmpfs, mode 0400) instead of an
     * environment variable. Secrets only.
     */
    mountPath: Type.Optional(SecretMountPathSchema),
  },
  strict
);
/** Replaces every variable of the level. */
export const PutVariablesSchema = Type.Object(
  { variables: Type.Array(VariableInputSchema, { maxItems: 500 }) },
  strict
);
/** `value` is absent for secret variables: they are never returned. */
export const VariableSchema = Type.Object(
  {
    key: EnvKeySchema,
    value: Type.Optional(Type.String()),
    isSecret: Type.Boolean(),
    /** M3: always set by the API; absent for M2 clients means `default`. */
    profile: Type.Optional(VariableProfileSchema),
    /** M5: the provider reference of a secret that is not stored by NTAcorn. Never a value. */
    secretRef: Type.Optional(SecretRefSchema),
    /** M5-A: the file the secret is mounted at; absent for an environment variable. */
    mountPath: Type.Optional(SecretMountPathSchema),
    updatedAt: DateTimeSchema,
  },
  strict
);
export const VariableListSchema = list(VariableSchema);

/**
 * Cross-field rules of PUT .../variables (M5): a `secretRef` replaces the value and makes the
 * variable a secret whatever `isSecret` says (its default is false); `mountPath` is for secrets
 * only; two secrets cannot share a mount path.
 */
export function validateVariableInputs(variables: readonly Static<typeof VariableInputSchema>[]): Issue[] {
  const issues: Issue[] = [];
  const paths = new Set<string>();
  variables.forEach((variable, index) => {
    if (variable.secretRef && variable.value !== undefined)
      issues.push(issue(pointer("variables", index, "value"), "VALIDATION_ERROR", "A secretRef replaces the value"));
    if (variable.mountPath !== undefined) {
      if (!variable.isSecret && !variable.secretRef)
        issues.push(
          issue(pointer("variables", index, "mountPath"), "VALIDATION_ERROR", "Only a secret is mounted as a file")
        );
      if (paths.has(variable.mountPath))
        issues.push(issue(pointer("variables", index, "mountPath"), "VALIDATION_ERROR", "Duplicate mount path"));
      paths.add(variable.mountPath);
    }
  });
  return issues;
}

// Domains.
export const DomainSchema = Type.Object(
  {
    id: IdSchema,
    resourceId: IdSchema,
    host: HostnameSchema,
    origin: DomainOriginSchema,
    /** Absent: inherited. */
    tls: Type.Optional(TlsStrategySchema),
    primary: Type.Boolean(),
    redirectTo: Type.Optional(HostnameSchema),
    redirectPermanent: Type.Boolean(),
    /** The uploaded ManualCertificate (M5-L), served once the effective strategy is `manual`. */
    manualCertificateId: Type.Optional(IdSchema),
    certificate: Type.Object(
      {
        status: CertificateStatusSchema,
        issuer: Type.Optional(Type.String()),
        notBefore: Type.Optional(DateTimeSchema),
        notAfter: Type.Optional(DateTimeSchema),
        error: Type.Optional(Type.String()),
      },
      strict
    ),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export const DomainListSchema = list(DomainSchema);
/** Custom domains only: the platform hostname is attached automatically when a resource is exposed. */
export const CreateDomainSchema = Type.Object(
  {
    host: HostnameSchema,
    tls: Type.Optional(TlsStrategySchema),
    primary: Type.Optional(Type.Boolean()),
    redirectTo: Type.Optional(HostnameSchema),
    redirectPermanent: Type.Optional(Type.Boolean()),
  },
  strict
);
export const UpdateDomainSchema = Type.Object(
  {
    tls: Type.Optional(Type.Union([TlsStrategySchema, Type.Null()])),
    primary: Type.Optional(Type.Boolean()),
    redirectTo: Type.Optional(Type.Union([HostnameSchema, Type.Null()])),
    redirectPermanent: Type.Optional(Type.Boolean()),
  },
  { ...strict, minProperties: 1 }
);

// Effective configuration.
export const EffectiveConfigViewSchema = Type.Object(
  {
    config: EffectiveConfigSchema,
    /** specHash a deployment would produce now. */
    currentSpecHash: Type.String(),
    activeSpecHash: Type.Optional(Type.String()),
    /** True when currentSpecHash differs from the active deployment's (NTA-44). */
    pendingChanges: Type.Boolean(),
  },
  strict
);

// Deployments.
const DeploymentProperties = {
  id: IdSchema,
  resourceId: IdSchema,
  revision: Type.Integer({ minimum: 1 }),
  status: DeploymentStatusSchema,
  trigger: DeploymentTriggerSchema,
  triggeredBy: Type.String(),
  sourceRef: DeploymentSourceRefSchema,
  artifact: Type.Optional(ArtifactSchema),
  specHash: Type.Optional(Type.String()),
  rollbackOf: Type.Optional(IdSchema),
  error: Type.Optional(DeploymentErrorSchema),
  queuedAt: DateTimeSchema,
  startedAt: Type.Optional(DateTimeSchema),
  activatedAt: Type.Optional(DateTimeSchema),
  finishedAt: Type.Optional(DateTimeSchema),
};
export const DeploymentSchema = Type.Object(DeploymentProperties, strict);
export const DeploymentListSchema = list(DeploymentSchema);
export const DeploymentDetailSchema = Type.Object(
  {
    ...DeploymentProperties,
    effectiveConfig: Type.Optional(EffectiveConfigSchema),
    spec: Type.Optional(DeploymentSpecSchema),
  },
  strict
);
export const CreateDeploymentSchema = Type.Object(
  {
    trigger: Type.Optional(Type.Enum(["manual", "cli", "api"])),
    /** Git ref to build instead of the resource's. */
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  },
  strict
);
export const DeploymentEventSchema = Type.Object(
  {
    id: Type.Integer(),
    deploymentId: IdSchema,
    at: DateTimeSchema,
    type: Type.String(),
    fromStatus: Type.Optional(DeploymentStatusSchema),
    toStatus: Type.Optional(DeploymentStatusSchema),
    data: Type.Optional(
      Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]))
    ),
  },
  strict
);
export const DeploymentEventListSchema = list(DeploymentEventSchema);
export const DeploymentLogsQuerySchema = Type.Object(
  {
    stream: Type.Optional(Type.Enum(["build", "runtime"])),
    follow: Type.Optional(Type.Boolean()),
    /** M5-E: the last lines of the file logs of the revision (runtime: stdout and stderr merged by time). */
    tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  },
  strict
);
export const AcceptedSchema = Type.Object({ status: Type.Literal("accepted") }, strict);

// Configuration validation (POST /config/validate, `acorn validate`).
export const ValidateConfigSchema = Type.Object(
  {
    /** paas.yaml content. */
    content: Type.String({ maxLength: 262_144 }),
    resourceSlugs: Type.Optional(Type.Array(SlugSchema)),
  },
  strict
);
export const ValidateConfigResultSchema = Type.Object(
  { valid: Type.Boolean(), config: Type.Optional(PaasConfigV1Schema), issues: Type.Array(IssueSchema) },
  strict
);

export type InstanceSettingsView = StaticDecode<typeof InstanceSettingsViewSchema>;
export type UpdateInstanceSettings = Static<typeof UpdateInstanceSettingsSchema>;
export type Project = StaticDecode<typeof ProjectSchema>;
export type CreateProject = Static<typeof CreateProjectSchema>;
export type UpdateProject = Static<typeof UpdateProjectSchema>;
export type Environment = StaticDecode<typeof EnvironmentSchema>;
export type CreateEnvironment = Static<typeof CreateEnvironmentSchema>;
export type UpdateEnvironment = Static<typeof UpdateEnvironmentSchema>;
export type Resource = StaticDecode<typeof ResourceSchema>;
export type CreateResource = Static<typeof CreateResourceSchema>;
export type UpdateResource = Static<typeof UpdateResourceSchema>;
export type VariableInput = Static<typeof VariableInputSchema>;
export type Variable = StaticDecode<typeof VariableSchema>;
export type Domain = StaticDecode<typeof DomainSchema>;
export type CreateDomain = Static<typeof CreateDomainSchema>;
export type UpdateDomain = Static<typeof UpdateDomainSchema>;
export type EffectiveConfigView = Static<typeof EffectiveConfigViewSchema>;
export type Deployment = StaticDecode<typeof DeploymentSchema>;
export type DeploymentDetail = StaticDecode<typeof DeploymentDetailSchema>;
export type CreateDeployment = Static<typeof CreateDeploymentSchema>;
export type DeploymentEvent = StaticDecode<typeof DeploymentEventSchema>;
export type ValidateConfig = Static<typeof ValidateConfigSchema>;
export type ValidateConfigResult = Static<typeof ValidateConfigResultSchema>;
