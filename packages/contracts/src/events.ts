import { Type, type Static } from "typebox";
import { IdSchema, NetworkScopeSchema, ResourceTypeSchema, SlugSchema } from "./common";
import { DeploymentStatusSchema, DeploymentTriggerSchema } from "./domain";
import { CertificateStatusSchema, DomainOriginSchema, TlsStrategySchema } from "./edge";
import { ErrorCodeSchema } from "./errors";
import { GitProviderKindSchema, PendingTriggerReasonSchema, PendingTriggerWaitSchema } from "./git";
import { ServerStatusSchema } from "./servers";

// Events of the core bus (spec 3.8). Stable names; payloads hold ids and scalars only, never secrets.
// Future subscribers: notifications (NTA-71), NTMetrics, GitHub Deployments (NTA-19).

const object = <T extends Parameters<typeof Type.Object>[0]>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

const ProjectRef = { projectId: IdSchema };
const EnvironmentRef = { ...ProjectRef, environmentId: IdSchema };
const ResourceRef = { ...EnvironmentRef, resourceId: IdSchema };
const DeploymentRef = { ...ResourceRef, deploymentId: IdSchema, revision: Type.Integer({ minimum: 1 }) };
const DomainRef = { ...ResourceRef, host: Type.String(), origin: DomainOriginSchema };
const PendingTriggerRef = {
  pendingTriggerId: IdSchema,
  resourceId: IdSchema,
  commitSha: Type.String(),
  ref: Type.String(),
  reason: PendingTriggerReasonSchema,
  environmentId: Type.Optional(IdSchema),
  prNumber: Type.Optional(Type.Integer({ minimum: 1 })),
};
const NetworkRef = {
  networkName: Type.String(),
  scope: NetworkScopeSchema,
  projectId: IdSchema,
  environmentId: Type.Optional(IdSchema),
};

export const EventPayloadSchemas = {
  "project.created": object({ ...ProjectRef, slug: SlugSchema }),
  "project.deleted": object({ ...ProjectRef, slug: SlugSchema }),
  "environment.created": object({ ...EnvironmentRef, slug: SlugSchema }),
  "environment.deleted": object({ ...EnvironmentRef, slug: SlugSchema }),
  "resource.created": object({ ...ResourceRef, slug: SlugSchema, type: ResourceTypeSchema }),
  "resource.updated": object({ ...ResourceRef, slug: SlugSchema, type: ResourceTypeSchema }),
  "resource.deleted": object({ ...ResourceRef, slug: SlugSchema, type: ResourceTypeSchema }),
  "deployment.queued": object({ ...DeploymentRef, trigger: DeploymentTriggerSchema }),
  "deployment.status_changed": object({ ...DeploymentRef, from: DeploymentStatusSchema, to: DeploymentStatusSchema }),
  "deployment.succeeded": object(DeploymentRef),
  "deployment.failed": object({ ...DeploymentRef, errorCode: ErrorCodeSchema }),
  "domain.attached": object(DomainRef),
  "domain.detached": object(DomainRef),
  "certificate.status_changed": object({ ...DomainRef, status: CertificateStatusSchema, strategy: TlsStrategySchema }),
  "network.created": object(NetworkRef),
  "network.removed": object(NetworkRef),
  "edge.attached": object({ networkName: Type.String(), edgeContainer: Type.String() }),
  "edge.detached": object({ networkName: Type.String(), edgeContainer: Type.String() }),
  // M3 (spec M3 3): webhooks, triggers and previews.
  /** A verified webhook delivery, once per delivery id (I31), before it is queued. */
  "git.event.received": object({
    provider: GitProviderKindSchema,
    deliveryId: Type.String(),
    /** `X-GitHub-Event`. */
    event: Type.String(),
    installationId: Type.Optional(Type.Integer()),
    repoId: Type.Optional(Type.Integer()),
  }),
  /** A matched trigger waits for its gate (CI or approval) in pending_triggers. */
  "trigger.pending": object({
    ...PendingTriggerRef,
    waitingFor: PendingTriggerWaitSchema,
  }),
  /** The gate opened: the deployment is queued. `pendingTriggerId` is absent without a gate. */
  "trigger.fired": object({
    resourceId: IdSchema,
    pendingTriggerId: Type.Optional(IdSchema),
    triggerId: Type.Optional(IdSchema),
    deploymentId: IdSchema,
    commitSha: Type.String(),
    ref: Type.String(),
    reason: PendingTriggerReasonSchema,
  }),
  /** The pending trigger is abandoned: failed CI, expired after 24 h or replaced by a new push (I35). */
  "trigger.dropped": object({
    ...PendingTriggerRef,
    cause: Type.Enum(["ci_failed", "expired", "superseded", "closed"]),
  }),
  "preview.created": object({ ...EnvironmentRef, slug: SlugSchema, pullRequest: Type.Integer({ minimum: 1 }) }),
  "preview.destroyed": object({
    ...EnvironmentRef,
    slug: SlugSchema,
    pullRequest: Type.Integer({ minimum: 1 }),
    cause: Type.Enum(["closed", "expired", "manual"]),
  }),
  // M5 (spec M5 2): what the notifications follow (NTA-71) besides the deployment events.
  /** The first deployment of a preview is active: its URL answers (PreviewState `active`). */
  "preview.ready": object({ ...EnvironmentRef, slug: SlugSchema, pullRequest: Type.Integer({ minimum: 1 }) }),
  /** A server changed status; `offline` is the "agent disconnected" notification. */
  "server.status_changed": object({
    serverId: IdSchema,
    slug: SlugSchema,
    from: ServerStatusSchema,
    to: ServerStatusSchema,
  }),
  "backup.succeeded": object({
    ...ResourceRef,
    policyId: IdSchema,
    runId: IdSchema,
    sizeBytes: Type.Integer({ minimum: 0 }),
  }),
  "backup.failed": object({ ...ResourceRef, policyId: IdSchema, runId: IdSchema, errorCode: ErrorCodeSchema }),
  "restore.succeeded": object({ ...ResourceRef, runId: IdSchema }),
  "restore.failed": object({ ...ResourceRef, runId: IdSchema, errorCode: ErrorCodeSchema }),
  /** Sent by the daily job at each threshold of CERTIFICATE_EXPIRY_ALERT_DAYS (M5-L). */
  "certificate.expiring": object({
    ...DomainRef,
    strategy: TlsStrategySchema,
    notAfter: Type.String(),
    daysLeft: Type.Integer({ minimum: 0 }),
  }),
} as const;

export type EventName = keyof typeof EventPayloadSchemas;
export const EVENT_NAMES = Object.keys(EventPayloadSchemas) as EventName[];
export type AcornEvents = { [Name in EventName]: Static<(typeof EventPayloadSchemas)[Name]> };
export type AcornEvent = { [Name in EventName]: { name: Name; payload: AcornEvents[Name] } }[EventName];
