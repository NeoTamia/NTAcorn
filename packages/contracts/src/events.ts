import { Type, type Static } from "typebox";
import { IdSchema, NetworkScopeSchema, ResourceTypeSchema, SlugSchema } from "./common";
import { DeploymentStatusSchema, DeploymentTriggerSchema } from "./domain";
import { CertificateStatusSchema, DomainOriginSchema, TlsStrategySchema } from "./edge";
import { ErrorCodeSchema } from "./errors";

// Events of the core bus (spec 3.8). Stable names; payloads hold ids and scalars only, never secrets.
// Future subscribers: notifications (NTA-71), NTMetrics, GitHub Deployments (NTA-19).

const object = <T extends Parameters<typeof Type.Object>[0]>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

const ProjectRef = { projectId: IdSchema };
const EnvironmentRef = { ...ProjectRef, environmentId: IdSchema };
const ResourceRef = { ...EnvironmentRef, resourceId: IdSchema };
const DeploymentRef = { ...ResourceRef, deploymentId: IdSchema, revision: Type.Integer({ minimum: 1 }) };
const DomainRef = { ...ResourceRef, host: Type.String(), origin: DomainOriginSchema };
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
} as const;

export type EventName = keyof typeof EventPayloadSchemas;
export const EVENT_NAMES = Object.keys(EventPayloadSchemas) as EventName[];
export type AcornEvents = { [Name in EventName]: Static<(typeof EventPayloadSchemas)[Name]> };
export type AcornEvent = { [Name in EventName]: { name: Name; payload: AcornEvents[Name] } }[EventName];
