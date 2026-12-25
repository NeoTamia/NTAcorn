import type {
  ConfigVariable,
  CreateDomain,
  CreateEnvironment,
  CreateProject,
  CreateResource,
  DeploymentEvent,
  DeploymentRecord,
  DesiredRuntimeState,
  Domain,
  Environment,
  InstanceSettingsView,
  Project,
  Resource,
  ResourceStatus,
  UpdateDomain,
  UpdateEnvironment,
  UpdateInstanceSettings,
  UpdateProject,
  UpdateResource,
  Variable,
  VariableInput,
} from "@neotamia/ntacorn-contracts";
import type { Database } from "../client";
import type { SecretCipher } from "./cipher";
import { createDeploymentHistoryRepository } from "./history";
import { createEnvironmentRepository, createInstanceRepository, createProjectRepository } from "./projects";
import { createDomainRepository, createResourceRepository } from "./resources";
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
  create(projectId: string, input: CreateEnvironment): Promise<Environment>;
  listByProject(projectId: string): Promise<Environment[]>;
  findById(environmentId: string): Promise<Environment | null>;
  update(environmentId: string, input: UpdateEnvironment): Promise<Environment | null>;
  markDeleting(environmentId: string): Promise<Environment | null>;
  /** Fails while resources remain. Variables of the environment cascade. */
  remove(environmentId: string): Promise<boolean>;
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
}

/** An environment-level scope when `resourceId` is absent. */
export interface VariableScope {
  environmentId: string;
  resourceId?: string | undefined;
}

export interface VariableRepository {
  /** Secret values come back without `value`. */
  list(scope: VariableScope): Promise<Variable[]>;
  /** Replaces every variable of the scope in one transaction. Secret values are encrypted (Q8). */
  replace(scope: VariableScope, variables: VariableInput[]): Promise<Variable[]>;
  /** Environment and resource variables with clear values, for the resolve step only (never returned by the API). */
  resolve(scope: { environmentId: string; resourceId: string }): Promise<ConfigVariable[]>;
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
   */
  desiredRuntimeState(instanceId: string): Promise<DesiredRuntimeRead>;
  /** Queued and in-flight deployments of the resources, oldest revision first. */
  listPending(resourceIds: string[]): Promise<DeploymentRecord[]>;
  /** Events after `afterId`, in order (at most 1000). */
  listEvents(deploymentId: string, afterId?: number): Promise<DeploymentEvent[]>;
}

export interface Repositories {
  instance: InstanceSettingsRepository;
  projects: ProjectRepository;
  environments: EnvironmentRepository;
  resources: ResourceRepository;
  domains: DomainRepository;
  variables: VariableRepository;
  deployments: DeploymentHistoryRepository;
}

export interface RepositoryOptions {
  /** Encrypts secret variables. Without it, secret variables are refused with UNSUPPORTED. */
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
  };
}
