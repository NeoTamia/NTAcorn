import type {
  ConfigVariable,
  CreateDomain,
  CreateEnvironment,
  CreateProject,
  CreateResource,
  CreateServer,
  DeploymentEvent,
  DeploymentRecord,
  DesiredRuntimeState,
  Domain,
  Environment,
  EnvironmentDefaults,
  InstanceSettingsView,
  PreviewInfo,
  Project,
  Resource,
  ResourceStatus,
  Server,
  ServerJoinToken,
  ServerStatus,
  UpdateDomain,
  UpdateEnvironment,
  UpdateInstanceSettings,
  UpdateProject,
  UpdateResource,
  UpdateServer,
  Variable,
  VariableInput,
  VariableProfile,
} from "@neotamia/ntacorn-contracts";
import type { Database } from "../client";
import { createAuditEventRepository, type AuditEventRepository } from "./audit";
import {
  createAuthRepositories,
  type ApiTokenRepository,
  type DeviceLoginRepository,
  type InvitationRepository,
  type MembershipRepository,
  type OrganizationRepository,
  type ProjectRoleRepository,
  type UserRepository,
} from "./auth";
import type { SecretCipher } from "./cipher";
import {
  createGitRepositories,
  type DeployTriggerRepository,
  type ExternalDeploymentRepository,
  type GitAppRepository,
  type GitInstallationRepository,
  type PendingTriggerRepository,
  type PreviewPolicyRepository,
  type ProjectInstallationRepository,
  type RepositoryLinkRepository,
  type WebhookDeliveryRepository,
} from "./git";
import { createDeploymentHistoryRepository } from "./history";
import { createProductionRepositories, type ProductionRepositories } from "./production";
import { createEnvironmentRepository, createInstanceRepository, createProjectRepository } from "./projects";
import { createDomainRepository, createResourceRepository } from "./resources";
import { createJoinTokenRepository, createServerRepository } from "./servers";
import { createVariableRepository } from "./variables";

// Repositories of the API (lot F). Each repository validates JSONB with the contract schemas on write
// and on read (see ../json.ts) and maps constraint violations to the stable error codes (SLUG_TAKEN,
// DOMAIN_TAKEN, PRIMARY_DOMAIN_CONFLICT, REDIRECT_INVALID...). Errors are AcornError with safe messages.

export interface InstanceSettingsRepository {
  /** Creates the singleton row with a fresh instanceId on first start. */
  ensure(defaults: { baseDomain: string }): Promise<InstanceSettingsView>;
  get(): Promise<InstanceSettingsView | null>;
  update(input: UpdateInstanceSettings): Promise<InstanceSettingsView>;
}

export interface ProjectRepository {
  /** Creates the project and its `production` environment in one transaction (I2). */
  create(input: CreateProject): Promise<{ project: Project; environment: Environment }>;
  list(): Promise<Project[]>;
  findById(projectId: string): Promise<Project | null>;
  update(projectId: string, input: UpdateProject): Promise<Project | null>;
  markDeleting(projectId: string): Promise<Project | null>;
  /** Fails while environments remain (RESTRICT foreign keys, spec 2.5). */
  remove(projectId: string): Promise<boolean>;
}

export interface EnvironmentRepository {
  /**
   * `input.serverId` (default the local server) must name a server that is not being removed
   * (SERVER_NOT_FOUND otherwise) and keep a `project` network scope on one server (I21).
   */
  create(projectId: string, input: CreateEnvironment): Promise<Environment>;
  listByProject(projectId: string): Promise<Environment[]>;
  /** Environments of a server (M2), by project then creation. */
  listByServer(serverId: string): Promise<Environment[]>;
  findById(environmentId: string): Promise<Environment | null>;
  update(environmentId: string, input: UpdateEnvironment): Promise<Environment | null>;
  markDeleting(environmentId: string): Promise<Environment | null>;
  /** Fails while resources remain. Variables of the environment cascade. */
  remove(environmentId: string): Promise<boolean>;
  /**
   * Moves the environment to another server (M2). Refused with ENVIRONMENT_HAS_DEPLOYMENTS while it
   * has an active, queued or in-flight deployment (I20), with NETWORK_SCOPE_SPANS_SERVERS when its
   * project is in `project` network scope and has environments on another server (I21), with
   * SERVER_NOT_FOUND when the server is unknown or being removed. The platform domains of its
   * resources follow the base domain of the new server (M2-F). Null when the environment is unknown.
   */
  assignServer(environmentId: string, serverId: string): Promise<Environment | null>;
  findBySlug(projectId: string, slug: string): Promise<Environment | null>;
  /**
   * The preview environment of a pull request (M3-F), on the server of its template. Counted under
   * the project lock: PREVIEW_LIMIT_REACHED once the project has `maxConcurrent` previews, SLUG_TAKEN
   * when the slug is used. I21 holds as for any environment.
   */
  createPreview(projectId: string, input: CreatePreviewEnvironmentInput): Promise<Environment>;
  /** A new head of the pull request: the preview info and its expiry (inactivity TTL, M3-F). */
  touchPreview(environmentId: string, input: { preview: PreviewInfo; expiresAt: Date }): Promise<Environment | null>;
  /** Preview environments of the project, those being deleted included. */
  listPreviews(projectId: string): Promise<Environment[]>;
  /** Active preview environments whose expiresAt passed, on the database clock unless `now` is given. */
  listExpiredPreviews(now?: Date): Promise<Environment[]>;
}

export interface CreatePreviewEnvironmentInput {
  slug: string;
  name: string;
  serverId: string;
  defaults?: EnvironmentDefaults | undefined;
  preview: PreviewInfo;
  expiresAt: Date;
  maxConcurrent: number;
}

export interface PlatformDomainOption {
  /**
   * Platform hostname of the resource. Attached in the same transaction when the resource becomes
   * exposed, detached when it stops being exposed (I10).
   */
  platformHost?: string | undefined;
}

export interface ResourceRepository {
  create(environmentId: string, input: CreateResource, options?: PlatformDomainOption): Promise<Resource>;
  listByEnvironment(environmentId: string): Promise<Resource[]>;
  findById(resourceId: string): Promise<Resource | null>;
  /** Optimistic concurrency: null when `expectedSpecVersion` is stale (SPEC_VERSION_CONFLICT). */
  update(
    resourceId: string,
    input: UpdateResource,
    expectedSpecVersion: number,
    options?: PlatformDomainOption
  ): Promise<Resource | null>;
  /** Follows RESOURCE_TRANSITIONS: false when the move is refused (a deleting resource stays deleting). */
  setStatus(resourceId: string, status: ResourceStatus): Promise<boolean>;
  /** Deployments, domains and variables of the resource cascade. */
  remove(resourceId: string): Promise<boolean>;
}

export interface DomainRepository {
  /** Refused on an unexposed resource (I10) and when redirects would break I9. */
  attach(resourceId: string, input: CreateDomain & { origin: "platform" | "custom" }): Promise<Domain>;
  listByResource(resourceId: string): Promise<Domain[]>;
  findById(domainId: string): Promise<Domain | null>;
  update(domainId: string, input: UpdateDomain): Promise<Domain | null>;
  /** Refused while another domain redirects to this one (I9). */
  detach(domainId: string): Promise<boolean>;
  /**
   * Domains to probe on a server (NTA-84): those of resources with an active deployment in its
   * environments, except `tls: off` ones, with their lineage for the bus events.
   */
  listProbeTargets(serverId: string, options?: { resourceId?: string | undefined }): Promise<ProbeTarget[]>;
  /** Certificate state seen by the agent probe (NTA-84). Null when the host is not attached. */
  updateCertificate(
    host: string,
    certificate: {
      status: Domain["certificate"]["status"];
      issuer?: string | undefined;
      notBefore?: Date | undefined;
      notAfter?: Date | undefined;
      error?: string | undefined;
    }
  ): Promise<Domain | null>;
}

/** A domain to probe, with what a `certificate.status_changed` event carries. */
export interface ProbeTarget {
  domain: Domain;
  projectId: string;
  environmentId: string;
}

/** Health facts stored by the heartbeat. */
export interface ServerSeen {
  agentVersion?: string | undefined;
  dockerVersion?: string | undefined;
  certificateExpiresAt?: Date | undefined;
}

/** Fields set together with a status change (join, certificate renewal). */
export interface ServerTransitionPatch {
  endpoint?: string | undefined;
  certificateFingerprint?: string | undefined;
  certificateExpiresAt?: Date | undefined;
}

/** What a join or a certificate renewal pins on a remote server (I23). */
export interface ServerIdentity {
  endpoint?: string | undefined;
  certificateFingerprint: string;
  certificateExpiresAt?: Date | undefined;
  agentVersion?: string | undefined;
}

/** Servers (spec M2 2.1, 5). */
export interface ServerRepository {
  /** A `pending` remote server. SLUG_TAKEN when the slug is used. */
  create(input: CreateServer): Promise<Server>;
  get(serverId: string): Promise<Server | null>;
  getBySlug(slug: string): Promise<Server | null>;
  /** Local server first, then by slug. */
  list(): Promise<Server[]>;
  update(serverId: string, input: UpdateServer): Promise<Server | null>;
  /** A successful health check: lastSeenAt is now, with what the agent reported. */
  markSeen(serverId: string, seen?: ServerSeen): Promise<Server | null>;
  /** Pins the agent identity of a remote server, whatever its status. Null for an unknown or local server. */
  setIdentity(serverId: string, identity: ServerIdentity): Promise<Server | null>;
  /**
   * Moves along SERVER_TRANSITIONS when the current status is `from`; null when it is no longer
   * (a concurrent heartbeat moved it). Throws on a refused transition.
   */
  transition(
    serverId: string,
    from: ServerStatus,
    to: ServerStatus,
    patch?: ServerTransitionPatch
  ): Promise<Server | null>;
  /** Deletes the server: SERVER_IN_USE while environments use it; the local server is refused (FORBIDDEN). */
  remove(serverId: string): Promise<boolean>;
}

/** Join tokens (I22): only the SHA-256 of a token is stored. */
export interface JoinTokenRepository {
  /** A new token for the server, valid `ttlMs` (JOIN_TOKEN_TTL_MS), revoking its unused ones. */
  issue(serverId: string, options: { ttlMs: number }): Promise<{ token: string; record: ServerJoinToken }>;
  /** The token when it could join now (known, unused, not expired), without spending it. */
  find(token: string): Promise<ServerJoinToken | null>;
  /** Marks the token used and returns it, atomically; null when unknown, already used or expired. */
  consume(token: string): Promise<ServerJoinToken | null>;
}

/** An environment-level scope when `resourceId` is absent. */
export interface VariableScope {
  environmentId: string;
  resourceId?: string | undefined;
  /** M3 (NTA-25). Absent: `default`. */
  profile?: VariableProfile | undefined;
}

export interface VariableRepository {
  /** Secret values come back without `value`. */
  list(scope: VariableScope): Promise<Variable[]>;
  /** Replaces every variable of the scope in one transaction. Secret values are encrypted (Q8). */
  replace(scope: VariableScope, variables: VariableInput[]): Promise<Variable[]>;
  /**
   * Environment and resource variables with clear values, for the resolve step only (never returned
   * by the API). With `preview` (a preview environment, NTA-25), a `preview` variable replaces the
   * `default` one of the same level and key.
   */
  resolve(scope: {
    environmentId: string;
    resourceId: string;
    preview?: boolean | undefined;
  }): Promise<ConfigVariable[]>;
  /**
   * Copies the variables of a scope to another one (a preview from its template, M3-F), replacing
   * what the target held. Secrets are decrypted and encrypted again for the target scope.
   */
  copy(from: VariableScope, to: VariableScope): Promise<number>;
}

/** A deployment left out of the desired runtime state. */
export interface SkippedDeployment {
  deploymentId: string;
  reason: "missing_snapshot" | "invalid_snapshot" | "other_instance";
}

export interface DesiredRuntimeRead {
  /** `partial` is set when a deployment had to be skipped. */
  state: DesiredRuntimeState;
  skipped: SkippedDeployment[];
}

/** Read side of deployments for the API; writes go through DeploymentStore. */
export interface DeploymentHistoryRepository {
  /** Most recent revision first. */
  listByResource(resourceId: string, limit?: number): Promise<DeploymentRecord[]>;
  findActive(resourceId: string): Promise<DeploymentRecord | null>;
  /**
   * The active deployment or, while a `recreate` deployment is starting or verifying, the one it
   * superseded when the runtime started: it stays the reference of the resource until the new one
   * is active (NTA-85).
   */
  findCurrent(resourceId: string): Promise<DeploymentRecord | null>;
  /**
   * What should run on the node, for reconcile at start (NTA-82): the snapshots of the active
   * deployments, of those the runtime is applying (starting, verifying) and of the last one of a
   * stopped resource, whose containers stay. Networks follow from them, with the edge on those of
   * an exposed service. A missing or invalid snapshot is skipped and makes the state partial.
   * With `serverId`, only the deployments of the environments on that server (M2), and the state
   * carries the server id.
   */
  desiredRuntimeState(instanceId: string, options?: { serverId?: string | undefined }): Promise<DesiredRuntimeRead>;
  /** Queued and in-flight deployments of the resources, oldest revision first. */
  listPending(resourceIds: string[]): Promise<DeploymentRecord[]>;
  /** Events after `afterId`, in order (at most 1000). */
  listEvents(deploymentId: string, afterId?: number): Promise<DeploymentEvent[]>;
}

export interface Repositories extends ProductionRepositories {
  instance: InstanceSettingsRepository;
  projects: ProjectRepository;
  environments: EnvironmentRepository;
  resources: ResourceRepository;
  domains: DomainRepository;
  variables: VariableRepository;
  deployments: DeploymentHistoryRepository;
  servers: ServerRepository;
  joinTokens: JoinTokenRepository;
  // M3 (spec M3 2).
  gitApps: GitAppRepository;
  gitInstallations: GitInstallationRepository;
  repositoryLinks: RepositoryLinkRepository;
  /** Lot J7 (M13): the installations each project may link repositories from. */
  projectInstallations: ProjectInstallationRepository;
  deployTriggers: DeployTriggerRepository;
  previewPolicies: PreviewPolicyRepository;
  pendingTriggers: PendingTriggerRepository;
  externalDeployments: ExternalDeploymentRepository;
  webhookDeliveries: WebhookDeliveryRepository;
  // M4 (spec M4 2).
  organizations: OrganizationRepository;
  memberships: MembershipRepository;
  projectRoles: ProjectRoleRepository;
  users: UserRepository;
  invitations: InvitationRepository;
  apiTokens: ApiTokenRepository;
  /** Pending device codes of `acorn login` (in auth_verification). */
  deviceLogins: DeviceLoginRepository;
  auditEvents: AuditEventRepository;
  // M5 (spec M5 2): see ProductionRepositories (production.ts).
}

export interface RepositoryOptions {
  /**
   * Encrypts secret variables, the secrets of the Git integration (Q8, M3-C) and those of M5
   * (provider and channel settings, frozen secrets, certificate keys). Without it, they are refused
   * with UNSUPPORTED.
   */
  cipher?: SecretCipher | undefined;
}

export function createRepositories(db: Database, options: RepositoryOptions = {}): Repositories {
  return {
    instance: createInstanceRepository(db),
    projects: createProjectRepository(db),
    environments: createEnvironmentRepository(db),
    resources: createResourceRepository(db),
    domains: createDomainRepository(db),
    variables: createVariableRepository(db, options.cipher),
    deployments: createDeploymentHistoryRepository(db),
    servers: createServerRepository(db),
    joinTokens: createJoinTokenRepository(db),
    ...createGitRepositories(db, options.cipher),
    ...createAuthRepositories(db),
    auditEvents: createAuditEventRepository(db),
    ...createProductionRepositories(db, options.cipher),
  };
}
