import { Type, type Static } from "typebox";
import {
  IdSchema,
  TimestampStringSchema,
  type DeploymentStrategy,
  type GitSource,
  type Issue,
  type ResourceType,
  type Result,
  type SecretRef,
} from "./common";
import { DeploymentSpecSchema, type DeploymentSpec, type ServiceSpec } from "./deployment-spec";
import type { DeploymentDetail } from "./api";
import type { EffectiveConfig } from "./config";
import type { Artifact, DeploymentError, DeploymentSourceRef, DeploymentStatus, DeploymentTrigger } from "./domain";
import type { EdgeRouteSpec, ResolvedTlsContext } from "./edge";
import type { CertificateCsrResponse, CertificateProbeResult, InstalledCertificate } from "./agent";
import type { PaasBuild } from "./paas";
import type { TerminalChannel, TerminalOpenOptions } from "./terminal";
import type { AgentManualCertificateBody } from "./certificates";
import type { DeploymentLogPage, EdgeStatsMinute, LogRange, LogStream } from "./observability";
import type { BackupTransfer, BackupTransferContext, BackupTransferResult } from "./backups";
import {
  OrganizationRoleSchema,
  PrincipalProjectRoleSchema,
  type AuditEventInput,
  type AuthzTarget,
  type Capability,
} from "./auth";

// Ports (spec 3.5): pure TypeScript interfaces implemented by plugins. Data crossing a port is
// declared as TypeBox schemas, so the M2 agent transport can validate it without new contracts.

export const RuntimeResourceRefSchema = Type.Object(
  {
    instanceId: IdSchema,
    projectId: IdSchema,
    environmentId: IdSchema,
    resourceId: IdSchema,
    /** Server of the environment (M2). Absent means the local server. */
    serverId: Type.Optional(IdSchema),
  },
  { additionalProperties: false }
);
export type RuntimeResourceRef = Static<typeof RuntimeResourceRefSchema>;

/** Progress reported by a port; the pipeline stores it as deployment_events. */
export const RuntimeEventSchema = Type.Object(
  {
    type: Type.Enum(["step", "log", "warning"]),
    message: Type.String(),
    at: Type.Optional(TimestampStringSchema),
    data: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
  },
  { additionalProperties: false }
);
export type RuntimeEvent = Static<typeof RuntimeEventSchema>;

export const ApplyResultSchema = Type.Object(
  {
    /** Docker networks created by this apply. */
    networksCreated: Type.Array(Type.String()),
    /** Networks the edge container was connected to by this apply. */
    edgeAttached: Type.Array(Type.String()),
    containers: Type.Array(
      Type.Object({ service: Type.String(), containerId: Type.String() }, { additionalProperties: false })
    ),
  },
  { additionalProperties: false }
);
export type ApplyResult = Static<typeof ApplyResultSchema>;

export const VerifyResultSchema = Type.Object(
  {
    healthy: Type.Boolean(),
    services: Type.Array(
      Type.Object(
        { service: Type.String(), healthy: Type.Boolean(), message: Type.Optional(Type.String()) },
        { additionalProperties: false }
      )
    ),
  },
  { additionalProperties: false }
);
export type VerifyResult = Static<typeof VerifyResultSchema>;

export const RuntimeStatusSchema = Type.Object(
  {
    state: Type.Enum(["running", "starting", "unhealthy", "stopped", "missing"]),
    deploymentId: Type.Optional(IdSchema),
    revision: Type.Optional(Type.Integer({ minimum: 1 })),
    services: Type.Array(
      Type.Object(
        {
          service: Type.String(),
          state: Type.String(),
          health: Type.Optional(Type.Enum(["healthy", "unhealthy", "starting", "none"])),
        },
        { additionalProperties: false }
      )
    ),
  },
  { additionalProperties: false }
);
export type RuntimeStatus = Static<typeof RuntimeStatusSchema>;

export const LogOptionsSchema = Type.Object(
  {
    follow: Type.Optional(Type.Boolean()),
    tail: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
    since: Type.Optional(TimestampStringSchema),
    service: Type.Optional(Type.String()),
  },
  { additionalProperties: false }
);
export type LogOptions = Static<typeof LogOptionsSchema>;

export const LogLineSchema = Type.Object(
  {
    at: TimestampStringSchema,
    stream: Type.Enum(["stdout", "stderr", "build"]),
    service: Type.Optional(Type.String()),
    line: Type.String(),
  },
  { additionalProperties: false }
);
export type LogLine = Static<typeof LogLineSchema>;

/** What should run on a node, for reconcile: active deployments and the networks they need. */
export const DesiredRuntimeStateSchema = Type.Object(
  {
    instanceId: IdSchema,
    deployments: Type.Array(DeploymentSpecSchema),
    /** Network names that must exist, with the edge attached when `edge` is true. */
    networks: Type.Array(Type.Object({ name: Type.String(), edge: Type.Boolean() }, { additionalProperties: false })),
    /**
     * True when the control plane could not read every deployment it wants (invalid snapshot):
     * reconcile then only repairs (networks, edge attachments) and removes nothing, since what
     * looks orphan may be wanted.
     */
    partial: Type.Optional(Type.Boolean()),
    /** Server the state is for (M2): required by a remote agent, absent means the local server. */
    serverId: Type.Optional(IdSchema),
  },
  { additionalProperties: false }
);
export type DesiredRuntimeState = Static<typeof DesiredRuntimeStateSchema>;

export const ReconcileReportSchema = Type.Object(
  {
    networksCreated: Type.Array(Type.String()),
    networksRemoved: Type.Array(Type.String()),
    edgeAttached: Type.Array(Type.String()),
    edgeDetached: Type.Array(Type.String()),
    orphanProjectsRemoved: Type.Array(Type.String()),
    errors: Type.Array(Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: false })),
  },
  { additionalProperties: false }
);
export type ReconcileReport = Static<typeof ReconcileReportSchema>;

export const AgentHealthSchema = Type.Object(
  {
    ok: Type.Boolean(),
    runtime: Type.Enum(["docker", "swarm", "kubernetes"]),
    version: Type.Optional(Type.String()),
    edge: Type.Optional(
      Type.Object({ container: Type.String(), running: Type.Boolean() }, { additionalProperties: false })
    ),
    // M2 (spec M2 3.2): reported by the agent, stored on the server by the heartbeat.
    serverId: Type.Optional(IdSchema),
    agentVersion: Type.Optional(Type.String({ maxLength: 100 })),
    dockerVersion: Type.Optional(Type.String({ maxLength: 100 })),
    certificateExpiresAt: Type.Optional(TimestampStringSchema),
  },
  { additionalProperties: false }
);
export type AgentHealth = Static<typeof AgentHealthSchema>;

/**
 * Who calls the API (spec 1.4). `admin` is the static administrator token (bootstrap, M4-C),
 * `user` a Better Auth session or a personal API token, `service` an integration such as NTSites
 * with explicit scopes (Q12). The authorization (packages/permissions) reads only this.
 */
export const PrincipalSchema = Type.Object(
  {
    /** The user id for a user; `admin` for the static token; the service name otherwise. */
    subject: Type.String({ minLength: 1 }),
    kind: Type.Enum(["admin", "user", "service"]),
    orgId: Type.Optional(Type.String()),
    /** `*`, or the capabilities an API token or a service is limited to. */
    scopes: Type.Array(Type.String()),
    // M4 (spec M4 2): the user behind a session or an API token, and its roles in `orgId`.
    userId: Type.Optional(IdSchema),
    /** Organization roles (a Membership); inheritance is resolved by packages/permissions. */
    roles: Type.Optional(Type.Array(OrganizationRoleSchema)),
    projectRoles: Type.Optional(Type.Array(PrincipalProjectRoleSchema)),
    /** The personal API token the request carried, for the audit log and `lastUsedAt`. */
    tokenId: Type.Optional(IdSchema),
  },
  { additionalProperties: false }
);
export type Principal = Static<typeof PrincipalSchema>;

export type RemoveVolumesPolicy = "per-retention" | "delete-all";

export interface RuntimeContext {
  signal: AbortSignal;
  /** Progress, stored as deployment_events. */
  emit(event: RuntimeEvent): void;
  /**
   * M5: the frozen values of the deployment's secrets (step `secrets` of the pipeline, M5-B). A
   * RemoteAgent sends them in the deploy operation (`deploy.secrets`). Absent without secrets.
   */
  resolveSecret?: SecretResolver | undefined;
}

export interface RuntimeCapabilities {
  strategies: DeploymentStrategy[];
  resourceTypes: ResourceType[];
  secrets: boolean;
}

export interface RuntimeAdapter {
  readonly kind: "docker" | "swarm" | "kubernetes";
  capabilities(): RuntimeCapabilities;
  /** Idempotent: applying the same spec again changes nothing. Creates networks/volumes, attaches the edge, starts services. */
  apply(spec: DeploymentSpec, ctx: RuntimeContext): Promise<ApplyResult>;
  /** Waits for health according to spec.services[].healthCheck. */
  verify(spec: DeploymentSpec, ctx: RuntimeContext): Promise<VerifyResult>;
  status(ref: RuntimeResourceRef): Promise<RuntimeStatus>;
  restart(ref: RuntimeResourceRef): Promise<void>;
  stop(ref: RuntimeResourceRef): Promise<void>;
  /** Removes services and edge attachments, then networks left unused; volumes per `options.volumes`. */
  remove(ref: RuntimeResourceRef, options: { volumes: RemoveVolumesPolicy }): Promise<void>;
  logs(ref: RuntimeResourceRef, options: LogOptions): AsyncIterable<LogLine>;
  /** Repairs the actual state from the desired one: missing networks, detached edge, orphans. */
  reconcile(desired: DesiredRuntimeState, ctx: RuntimeContext): Promise<ReconcileReport>;
}

export interface EdgeLabelInput {
  service: ServiceSpec;
  route: EdgeRouteSpec;
  networkName: string;
  multiNetwork: boolean;
  tlsContext: ResolvedTlsContext;
}

/** Edge abstraction (NTA-52): Caddy in M1, Traefik later. Pure: never touches Docker. */
export interface EdgeLabeler {
  labelsFor(input: EdgeLabelInput): Result<Record<string, string>, Issue[]>;
}

export interface EdgeProvider extends EdgeLabeler {
  readonly kind: "caddy" | "traefik";
  /** "acorn-caddy", attached by the runtime to exposed networks. */
  readonly containerName: string;
  validateRoute(route: EdgeRouteSpec): Issue[];
}

/** Generation separated from execution (NTA-55). Compose today, Swarm and Kubernetes later. */
/**
 * What an emitter needs of a deployment's secrets (M5-A), by `SecretMountSpec.key`: the values of the
 * `env` targets, which go into the service environment, and the node path of the `file` ones.
 */
export interface EmittedSecrets {
  values: Readonly<Record<string, string>>;
  files: Readonly<Record<string, string>>;
}

export interface ConfigEmitter<Output> {
  readonly format: "compose" | "swarm" | "kubernetes";
  /** Without `secrets`, a spec with secrets is refused. */
  emit(spec: DeploymentSpec, options: { edge: EdgeLabeler; secrets?: EmittedSecrets | undefined }): Output;
}

export interface LogSink {
  write(line: string): void;
}

export interface FetchedSource {
  /** Absolute path of the checkout (GitSource.path applied). */
  path: string;
  commitSha: string;
}

/** What a fetch receives beside the source. */
export interface SourceFetchContext {
  signal: AbortSignal;
  workdir: string;
  log: LogSink;
  /**
   * Short-lived credential of `source.repositoryLinkId` (M3, GitProvider.cloneCredential): used
   * instead of `source.credentialRef`, kept in memory only, never written nor logged.
   */
  credential?: { username: string; token: string } | undefined;
  /**
   * NTA-115 (security review M8): asked before a commit that no branch or tag holds is fetched by
   * its SHA, which GitHub serves for any pull request head, a fork's included. The pipeline allows
   * pull request deployments and the heads an approved pull request deployed. Absent: allowed (the
   * node's clone of a commit the control plane already fetched).
   */
  allowCommitOutsideRefs?: ((commitSha: string) => Promise<boolean>) | undefined;
}

/** Git clone (M1: git CLI), GitHub providers in M3. */
export interface SourceFetcher {
  fetch(source: GitSource, ctx: SourceFetchContext): Promise<FetchedSource>;
}

export interface BuildRequest {
  instanceId: string;
  projectId: string;
  environmentId: string;
  resourceId: string;
  deploymentId: string;
  build: PaasBuild;
  /** Absent for `image` builds. */
  source?: FetchedSource | undefined;
  /**
   * Repository `source` was fetched from (M2-B): a remote agent clones `source.commitSha` from it
   * on its node, since the control plane checkout path means nothing there.
   */
  repository?: GitSource | undefined;
}

export interface Builder {
  readonly kind: "image" | "dockerfile" | "compose" | "nixpacks" | "nix";
  build(request: BuildRequest, ctx: { signal: AbortSignal; log: LogSink }): Promise<Artifact>;
}

/** What an agent build receives beside the request (spec M2 3.3). */
export interface AgentBuildContext {
  signal: AbortSignal;
  log: LogSink;
  /** Git credential of `request.repository`, kept in memory only: never written nor logged. */
  credential?: string | undefined;
}

/** Control plane to node commands (NTA-18). LocalAgent in M1 (in-process), mTLS RemoteAgent in M2. */
export interface AgentClient {
  deploy(spec: DeploymentSpec, ctx: RuntimeContext): Promise<ApplyResult & VerifyResult>;
  restart(ref: RuntimeResourceRef): Promise<void>;
  stop(ref: RuntimeResourceRef): Promise<void>;
  remove(ref: RuntimeResourceRef, options: { volumes: RemoveVolumesPolicy }): Promise<void>;
  logs(ref: RuntimeResourceRef, options: LogOptions): AsyncIterable<LogLine>;
  health(): Promise<AgentHealth>;
  /** Repairs the node from the desired state (RuntimeAdapter.reconcile), at control plane start. */
  reconcile(desired: DesiredRuntimeState, ctx: RuntimeContext): Promise<ReconcileReport>;
  /** Builds on the node that will run the image (M2-B). LocalAgent uses the local builders. */
  build(request: BuildRequest, ctx: AgentBuildContext): Promise<Artifact>;
  /** TLS handshake with the node's edge for each host (M2-G). */
  probeCertificates(hosts: string[]): Promise<CertificateProbeResult[]>;
  /**
   * Renewal of the agent certificate (spec M2 4.3), step 1 (`POST /v1/certificate/csr`): a CSR for
   * a new key the agent keeps. Remote agents only; the LocalAgent has no certificate.
   */
  createCertificateCsr?(): Promise<CertificateCsrResponse>;
  /** Renewal, step 2 (`PUT /v1/certificate`): the agent swaps its TLS identity. Remote agents only. */
  installCertificate?(certificatePem: string): Promise<InstalledCertificate>;
  /**
   * Interactive `docker exec` in a running container of the resource (M4-E, terminal.ts). Absent
   * on an agent that cannot open one; the API then refuses the terminal.
   */
  openTerminal?(ref: RuntimeResourceRef, options: TerminalOpenOptions): Promise<TerminalChannel>;
  // M5: optional, so that agents without them keep the port. The control plane answers
  // NOT_IMPLEMENTED (or UNSUPPORTED) when the agent of a server has none.
  /** File logs of a deployment (M5-E): one page of one stream (`GET /v1/deployments/:id/logs`). */
  readDeploymentLogs?(
    ref: RuntimeResourceRef & { deploymentId: string },
    stream: LogStream,
    range: LogRange
  ): Promise<DeploymentLogPage>;
  /** Per-minute statistics of the node's edge since `since` (M5-G, `GET /v1/edge/stats`). */
  edgeStats?(since?: string): Promise<EdgeStatsMinute[]>;
  /** Writes a manual certificate where the edge reads it (M5-L, `PUT /v1/edge/certificates/:id`). */
  installManualCertificate?(certificateId: string, body: AgentManualCertificateBody): Promise<void>;
  removeManualCertificate?(certificateId: string): Promise<void>;
  /**
   * Runs a backup, restore or seed transfer on the node (lot AD, `backup` operation). Throws
   * BACKUP_FAILED or RESTORE_FAILED with a safe message.
   */
  transferBackup?(
    idempotencyKey: string,
    transfer: BackupTransfer,
    ctx: BackupTransferContext
  ): Promise<BackupTransferResult>;
}

/** Agents by server (implemented by apps/api): `local` is the LocalAgent, `remote` a RemoteAgent. */
export interface AgentRegistry {
  /** Throws AGENT_UNREACHABLE when the server is offline (I24), SERVER_NOT_FOUND when unknown. */
  forServer(serverId: string): AgentClient;
  /** The agent of the environment's server (I20), with the same errors. */
  forEnvironment(environmentId: string): Promise<AgentClient>;
}

/**
 * Certificate authority of the instance (M2-C, implemented by packages/transport/mtls with the
 * openssl CLI): ECDSA P-256, signs the agents' CSRs and issues the control plane client certificate.
 */
export interface CertificateAuthority {
  /** Creates the CA on first call, then returns it. */
  ensure(): Promise<{ caCertificatePem: string }>;
  /** Key pair and certificate signed by the CA, for `subject` (CN). */
  issueClient(subject: string): Promise<{ certificatePem: string; keyPem: string }>;
  /** Signs a CSR as a server certificate with these SANs, valid `days` days. Returns the PEM. */
  signCsr(csrPem: string, options: { subject: string; sans: string[]; days: number }): Promise<string>;
  /** SHA-256 of the certificate's DER encoding, lowercase hex. */
  fingerprint(certificatePem: string): string;
  /**
   * The expiry of a certificate this CA issued (security review L6): the renewal of an agent is
   * scheduled from the certificate it pinned, never from what the agent reports.
   */
  notAfter(certificatePem: string): Date;
}

/**
 * Identifies the caller of a request. Null lets the next authenticator of a composition try (M4:
 * `firstOf(session, apiToken, staticToken)`); throwing an AcornError (TOKEN_EXPIRED,
 * TWO_FACTOR_REQUIRED) stops the request with that problem.
 */
export interface Authenticator {
  authenticate(request: Request): Promise<Principal | null>;
}

/**
 * Authorization (spec M4 3, packages/permissions): CASL abilities from the principal's roles,
 * their inheritance and ABAC conditions, narrowed by its scopes.
 */
export interface Authorizer {
  can(principal: Principal, action: Capability, subject: AuthzTarget): boolean;
  /** Throws AcornError FORBIDDEN when `can` is false. */
  assert(principal: Principal, action: Capability, subject: AuthzTarget): void;
}

/** Audit log (spec M4 2): authentication and sensitive actions. Recording never throws to the caller's flow. */
export interface AuditLog {
  record(event: AuditEventInput): Promise<void>;
}

/**
 * M5: the value of a SecretRef for one deployment. Built by the pipeline over the frozen snapshot,
 * so an agent never reaches a provider. Throws SECRET_NOT_FOUND for a ref outside the spec.
 */
export interface SecretResolver {
  resolve(ref: SecretRef): Promise<string>;
}

// Persistence and queue ports of the deployment pipeline. `database` implements DeploymentStore on
// PostgreSQL (the source of truth); the API implements DeploymentQueue on Redis, which only
// dispatches ids (owner decision Q2). A lost queue message is recovered from listQueued.

/** A stored deployment: the API view plus the frozen snapshot and the worker lease. */
export type DeploymentRecord = DeploymentDetail & {
  leaseOwner?: string | undefined;
  leaseExpiresAt?: Date | undefined;
};

export interface EnqueueDeploymentInput {
  resourceId: string;
  trigger: DeploymentTrigger;
  /** Principal.subject. */
  triggeredBy: string;
  sourceRef: DeploymentSourceRef;
  rollbackOf?: string | undefined;
  /** Rollbacks reuse the artifact of the deployment they roll back to. */
  artifact?: Artifact | undefined;
}

export interface DeploymentEventInput {
  type: string;
  fromStatus?: DeploymentStatus | undefined;
  toStatus?: DeploymentStatus | undefined;
  data?: Record<string, string | number | boolean | null> | undefined;
}

export interface DeploymentStore {
  /** Allocates the next revision atomically (I5) and inserts a `queued` deployment. */
  enqueue(input: EnqueueDeploymentInput): Promise<DeploymentRecord>;
  get(deploymentId: string): Promise<DeploymentRecord | null>;
  /** Oldest queued deployments first. */
  listQueued(limit: number): Promise<DeploymentRecord[]>;
  /**
   * `queued` to `preparing` with a lease. Returns null when the deployment is no longer queued or
   * another deployment of the same resource is in flight (I4): the caller requeues it.
   */
  claim(deploymentId: string, owner: string, leaseMs: number): Promise<DeploymentRecord | null>;
  /** False when the lease was lost (expired and taken over, or the deployment left its in-flight state). */
  renewLease(deploymentId: string, owner: string, leaseMs: number): Promise<boolean>;
  /**
   * Moves along DEPLOYMENT_TRANSITIONS when the current status is `from`; sets the matching
   * timestamps and clears the lease on a terminal status. Throws on a refused transition.
   */
  transition(
    deploymentId: string,
    from: DeploymentStatus,
    to: DeploymentStatus,
    patch?: { error?: DeploymentError | undefined }
  ): Promise<DeploymentRecord>;
  /** Write-once (I6): throws when already written. */
  writeEffectiveConfig(deploymentId: string, config: EffectiveConfig): Promise<void>;
  /** Write-once (I6). */
  writeArtifact(deploymentId: string, artifact: Artifact): Promise<void>;
  /** Write-once (I6). */
  writeSnapshot(deploymentId: string, snapshot: { spec: DeploymentSpec; specHash: string }): Promise<void>;
  /** Moves the active deployment of the resource, other than `except`, to `superseded`. Returns its id. */
  supersedeActive(resourceId: string, except: string): Promise<string | null>;
  /** `verifying` to `active`, superseding any other active deployment in the same transaction (I3). */
  activate(deploymentId: string): Promise<{ superseded: string | null }>;
  /** In-flight deployments whose lease expired move to `failed` with INTERRUPTED. Returns them. */
  failExpiredLeases(now?: Date): Promise<DeploymentRecord[]>;
  appendEvent(deploymentId: string, event: DeploymentEventInput): Promise<void>;
}

export interface QueuedDeployment {
  deploymentId: string;
  resourceId: string;
}

export interface DeploymentQueue {
  enqueue(entry: QueuedDeployment): Promise<void>;
  /** Waits for the next entry; null when the signal aborts or the timeout elapses. */
  next(options: { signal: AbortSignal; timeoutMs?: number }): Promise<QueuedDeployment | null>;
  /** Puts back an entry that could not be claimed yet (resource busy), after a delay. */
  requeue(entry: QueuedDeployment, delayMs?: number): Promise<void>;
}
