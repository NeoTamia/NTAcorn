import { Type, type Static } from "typebox";
import { GitSourceSchema, HostnameSchema, IdSchema, TimestampStringSchema, issue, type Issue } from "./common";
import { DeploymentSpecSchema } from "./deployment-spec";
import { BackupTransferResultSchema, BackupTransferSchema } from "./backups";
import { ArtifactSchema } from "./domain";
import type { CertificateStatus } from "./edge";
import { ErrorCodeSchema } from "./errors";
import { PaasBuildSchema } from "./paas";
import { DeliveredSecretSchema } from "./secrets";
import {
  ApplyResultSchema,
  DesiredRuntimeStateSchema,
  LogOptionsSchema,
  ReconcileReportSchema,
  RuntimeEventSchema,
  RuntimeResourceRefSchema,
  VerifyResultSchema,
} from "./ports";
import { CertificateFingerprintSchema, JoinTokenSchema, ServerEndpointSchema } from "./servers";

// Protocol between the control plane and acorn-agent (spec M2 3.2). The control plane calls the agent
// over mTLS (M2-A); the only call the other way is the join. Every payload is validated on both
// sides with these schemas. Timestamps are ISO strings, like the other port payloads.

const strict = { additionalProperties: false } as const;
const Pem = Type.String({ minLength: 1, maxLength: 65_536 });

/** Routes of apps/agent, relative to the agent endpoint, and the join route of the API. */
export const AGENT_PATHS = {
  health: "/v1/health",
  operations: "/v1/operations",
  operationEvents: "/v1/operations/:operationId/events",
  operationCancel: "/v1/operations/:operationId/cancel",
  restart: "/v1/resources/restart",
  stop: "/v1/resources/stop",
  remove: "/v1/resources/remove",
  status: "/v1/resources/status",
  logs: "/v1/logs",
  certificateProbe: "/v1/certificates/probe",
  certificateCsr: "/v1/certificate/csr",
  certificate: "/v1/certificate",
  // M5: file logs of a deployment (M5-E), edge statistics (M5-G), manual certificates (M5-L).
  deploymentLogs: "/v1/deployments/:deploymentId/logs",
  edgeStats: "/v1/edge/stats",
  edgeCertificate: "/v1/edge/certificates/:certificateId",
} as const;
/** On the control plane, without the admin token: the join token authenticates the call. */
export const AGENT_JOIN_PATH = "/api/v1/agents/join";
/**
 * On the control plane, public (NTA-112): the instance CA certificate, which an agent compares
 * with ACORN_CA_FINGERPRINT before it sends its join token and its CSR.
 */
export const AGENT_CA_PATH = "/api/v1/agents/ca";

export const AgentCaSchema = Type.Object({ caCertificatePem: Pem }, strict);
export type AgentCa = Static<typeof AgentCaSchema>;

// Join (spec M2 4.3).

export const JoinRequestSchema = Type.Object(
  {
    token: JoinTokenSchema,
    /** CSR of the agent key, CN `agent:<slug>`, SAN the endpoint host. */
    csrPem: Pem,
    endpoint: ServerEndpointSchema,
    agentVersion: Type.String({ minLength: 1, maxLength: 100 }),
  },
  strict
);
export type JoinRequest = Static<typeof JoinRequestSchema>;

export const JoinResponseSchema = Type.Object(
  {
    serverId: IdSchema,
    instanceId: IdSchema,
    certificatePem: Pem,
    caCertificatePem: Pem,
    /** CN the agent requires from its clients: `control-plane:<instanceId>` (I23). */
    controlPlaneSubject: Type.String({ minLength: 1 }),
  },
  strict
);
export type JoinResponse = Static<typeof JoinResponseSchema>;

// Operations: long calls (deploy, build, reconcile, and the backup transfers of M5) run on the agent
// and stream their events.

export const OperationKindSchema = Type.Enum(["deploy", "build", "reconcile", "backup"]);
export type OperationKind = Static<typeof OperationKindSchema>;

/** Serializable subset of BuildRequest: the agent clones `source.commitSha` itself (M2-B). */
export const AgentBuildRequestSchema = Type.Object(
  {
    instanceId: IdSchema,
    projectId: IdSchema,
    environmentId: IdSchema,
    resourceId: IdSchema,
    deploymentId: IdSchema,
    build: PaasBuildSchema,
    /** Absent for `image` builds. */
    source: Type.Optional(
      Type.Object(
        {
          git: GitSourceSchema,
          commitSha: Type.String({ pattern: "^[0-9a-f]{7,64}$" }),
          /** Kept in memory by the agent for the clone only: never written nor logged. */
          credential: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
        },
        strict
      )
    ),
  },
  strict
);
export type AgentBuildRequest = Static<typeof AgentBuildRequestSchema>;

/** POST /v1/operations. Exactly the payload of `kind` is present (validateStartOperation). */
export const StartOperationBodySchema = Type.Object(
  {
    kind: OperationKindSchema,
    /** `<deploymentId>:<kind>` for deployments: the same key returns the existing operation. */
    idempotencyKey: Type.String({ minLength: 1, maxLength: 200 }),
    deploy: Type.Optional(
      Type.Object(
        {
          spec: DeploymentSpecSchema,
          /**
           * M5-A: the resolved values of `spec.secrets`, by key, kept in memory by the agent and
           * written only to the deployment's tmpfs. Never journaled nor logged.
           */
          secrets: Type.Optional(Type.Array(DeliveredSecretSchema, { maxItems: 500 })),
        },
        strict
      )
    ),
    build: Type.Optional(AgentBuildRequestSchema),
    reconcile: Type.Optional(Type.Object({ desired: DesiredRuntimeStateSchema }, strict)),
    /**
     * M5 (lot AD): a backup, restore or seed transfer on this node. Its destination credentials,
     * database passwords and backup key stay in memory: never journaled nor logged.
     */
    backup: Type.Optional(BackupTransferSchema),
  },
  strict
);
export type StartOperationBody = Static<typeof StartOperationBodySchema>;

/** The payload matches the kind: `deploy` for a deploy operation, and nothing else. */
export function validateStartOperation(body: StartOperationBody): Issue[] {
  const issues: Issue[] = [];
  for (const kind of OperationKindSchema.enum) {
    const present = body[kind] !== undefined;
    if (kind === body.kind && !present)
      issues.push(issue(`/${kind}`, "VALIDATION_ERROR", `A ${kind} operation requires its ${kind} payload`));
    if (kind !== body.kind && present)
      issues.push(issue(`/${kind}`, "VALIDATION_ERROR", `A ${body.kind} operation takes no ${kind} payload`));
  }
  return issues;
}

/** 202 answer of POST /v1/operations. */
export const StartOperationResultSchema = Type.Object({ operationId: IdSchema }, strict);
export type StartOperationResult = Static<typeof StartOperationResultSchema>;

export const OperationParamsSchema = Type.Object({ operationId: IdSchema }, strict);
/** GET /v1/operations/:operationId/events?after=<seq>: events with a greater seq, then live ones. */
export const OperationEventsQuerySchema = Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })) }, strict);

/** Result of AgentClient.deploy: apply then verify. */
export const DeployResultSchema = Type.Object(
  { ...ApplyResultSchema.properties, ...VerifyResultSchema.properties },
  strict
);
export type DeployResult = Static<typeof DeployResultSchema>;

/** Result schema of each operation kind, for the client that knows what it started. */
export const OPERATION_RESULT_SCHEMAS = {
  deploy: DeployResultSchema,
  build: ArtifactSchema,
  reconcile: ReconcileReportSchema,
  backup: BackupTransferResultSchema,
} as const;

/**
 * One entry of an operation journal, sent as the `data` of a server-sent event whose `id` is `seq`.
 * `seq` starts at 1 and grows by one; `result` and `error` are the last entry.
 */
export const OperationEventSchema = Type.Union([
  Type.Object({ seq: Type.Integer({ minimum: 1 }), type: Type.Literal("event"), event: RuntimeEventSchema }, strict),
  Type.Object(
    {
      seq: Type.Integer({ minimum: 1 }),
      type: Type.Literal("result"),
      result: Type.Union([DeployResultSchema, ArtifactSchema, ReconcileReportSchema, BackupTransferResultSchema]),
    },
    strict
  ),
  Type.Object(
    {
      seq: Type.Integer({ minimum: 1 }),
      type: Type.Literal("error"),
      /** AcornError of the agent; any other error is reported as INTERNAL_ERROR, without its message. */
      error: Type.Object({ code: ErrorCodeSchema, message: Type.String({ maxLength: 2000 }) }, strict),
    },
    strict
  ),
]);
export type OperationEvent = Static<typeof OperationEventSchema>;

// Resource commands: short calls answered directly.

/** POST /v1/resources/{restart,stop,status}. */
export const RuntimeRefBodySchema = RuntimeResourceRefSchema;
export type RuntimeRefBody = Static<typeof RuntimeRefBodySchema>;

/** POST /v1/resources/remove. */
export const RemoveResourceBodySchema = Type.Object(
  { ...RuntimeResourceRefSchema.properties, volumes: Type.Enum(["per-retention", "delete-all"]) },
  strict
);
export type RemoveResourceBody = Static<typeof RemoveResourceBodySchema>;

/** GET /v1/logs: server-sent events of LogLine, for the resource and options in the query string. */
export const AgentLogsQuerySchema = Type.Object(
  { ...RuntimeResourceRefSchema.properties, ...LogOptionsSchema.properties },
  strict
);
export type AgentLogsQuery = Static<typeof AgentLogsQuerySchema>;

// Certificates (NTA-84, M2-G): TLS probes of the node's edge, and renewal of the agent certificate.

export const CertificateProbeStateSchema = Type.Enum(["active", "pending", "failed"]);
export type CertificateProbeState = Static<typeof CertificateProbeStateSchema>;

/** POST /v1/certificates/probe. */
export const CertificateProbeRequestSchema = Type.Object(
  { hosts: Type.Array(HostnameSchema, { minItems: 1, maxItems: 200 }) },
  strict
);
export type CertificateProbeRequest = Static<typeof CertificateProbeRequestSchema>;

/**
 * What a TLS handshake with SNI `host` saw on the edge. Named `CertificateStatus` in spec M2 3.2,
 * a name the M1 contracts already give to the stored status (edge.ts).
 */
export const CertificateProbeResultSchema = Type.Object(
  {
    host: HostnameSchema,
    state: CertificateProbeStateSchema,
    issuer: Type.Optional(Type.String({ maxLength: 1000 })),
    notAfter: Type.Optional(TimestampStringSchema),
    checkedAt: TimestampStringSchema,
    /** Safe reason of a `failed` or `pending` state (no raw TLS output). */
    message: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  strict
);
export type CertificateProbeResult = Static<typeof CertificateProbeResultSchema>;

export const CertificateProbeResponseSchema = Type.Object({ items: Type.Array(CertificateProbeResultSchema) }, strict);
export type CertificateProbeResponse = Static<typeof CertificateProbeResponseSchema>;

/**
 * Stored status of a domain (domain_attachments.cert_status) for a probe state: a certificate past
 * its notAfter is `expired` even when the edge still serves it.
 */
export function certificateStatusOf(probe: CertificateProbeResult, now: Date = new Date()): CertificateStatus {
  if (probe.state === "failed") return "error";
  if (probe.state === "pending") return "pending";
  return probe.notAfter !== undefined && Date.parse(probe.notAfter) <= now.getTime() ? "expired" : "valid";
}

/** POST /v1/certificate/csr: a CSR for a new key, kept by the agent until the certificate comes back. */
export const CertificateCsrResponseSchema = Type.Object({ csrPem: Pem }, strict);
export type CertificateCsrResponse = Static<typeof CertificateCsrResponseSchema>;

/** PUT /v1/certificate: the signed certificate of the last CSR. The agent swaps its TLS identity. */
export const InstallCertificateBodySchema = Type.Object({ certificatePem: Pem }, strict);
export type InstallCertificateBody = Static<typeof InstallCertificateBodySchema>;

export const InstalledCertificateSchema = Type.Object(
  { fingerprint: CertificateFingerprintSchema, notAfter: TimestampStringSchema },
  strict
);
export type InstalledCertificate = Static<typeof InstalledCertificateSchema>;
