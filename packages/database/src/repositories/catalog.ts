import type {
  CreateDomain,
  CreateEnvironment,
  CreateProject,
  CreateResource,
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

// Repository signatures for the API (lot F implements them). Each repository validates JSONB with
// the contract schemas on write and on read (see ../json.ts) and maps constraint violations to the
// stable error codes (SLUG_TAKEN, DOMAIN_TAKEN, PRIMARY_DOMAIN_CONFLICT, SPEC_VERSION_CONFLICT).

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
  remove(environmentId: string): Promise<boolean>;
}

export interface ResourceRepository {
  create(environmentId: string, input: CreateResource): Promise<Resource>;
  listByEnvironment(environmentId: string): Promise<Resource[]>;
  findById(resourceId: string): Promise<Resource | null>;
  /** Optimistic concurrency: null when `expectedSpecVersion` is stale (SPEC_VERSION_CONFLICT). */
  update(resourceId: string, input: UpdateResource, expectedSpecVersion: number): Promise<Resource | null>;
  setStatus(resourceId: string, status: ResourceStatus): Promise<void>;
  remove(resourceId: string): Promise<boolean>;
}

export interface DomainRepository {
  attach(resourceId: string, input: CreateDomain & { origin: "platform" | "custom" }): Promise<Domain>;
  listByResource(resourceId: string): Promise<Domain[]>;
  findById(domainId: string): Promise<Domain | null>;
  update(domainId: string, input: UpdateDomain): Promise<Domain | null>;
  detach(domainId: string): Promise<boolean>;
}

export interface VariableRepository {
  /** Secret values come back without `value`. */
  list(scope: { environmentId: string; resourceId?: string | undefined }): Promise<Variable[]>;
  /** Replaces every variable of the scope in one transaction. */
  replace(
    scope: { environmentId: string; resourceId?: string | undefined },
    variables: VariableInput[]
  ): Promise<Variable[]>;
  /** Clear values for the resolve step only (never returned by the API). */
  resolve(scope: {
    environmentId: string;
    resourceId: string;
  }): Promise<{ key: string; value: string; isSecret: boolean }[]>;
}

export interface Repositories {
  instance: InstanceSettingsRepository;
  projects: ProjectRepository;
  environments: EnvironmentRepository;
  resources: ResourceRepository;
  domains: DomainRepository;
  variables: VariableRepository;
}

const notImplemented = (name: string) => (): never => {
  throw new Error(`${name} is not implemented yet (lot F)`);
};

function stub<T extends object>(name: string, methods: (keyof T)[]): T {
  return Object.fromEntries(methods.map(method => [method, notImplemented(`${name}.${String(method)}`)])) as T;
}

/** Skeleton: every method throws until lot F implements it. */
export function createRepositories(db: Database): Repositories {
  void db;
  return {
    instance: stub<InstanceSettingsRepository>("instance", ["ensure", "get", "update"]),
    projects: stub<ProjectRepository>("projects", ["create", "list", "findById", "update", "markDeleting", "remove"]),
    environments: stub<EnvironmentRepository>("environments", [
      "create",
      "listByProject",
      "findById",
      "update",
      "markDeleting",
      "remove",
    ]),
    resources: stub<ResourceRepository>("resources", [
      "create",
      "listByEnvironment",
      "findById",
      "update",
      "setStatus",
      "remove",
    ]),
    domains: stub<DomainRepository>("domains", ["attach", "listByResource", "findById", "update", "detach"]),
    variables: stub<VariableRepository>("variables", ["list", "replace", "resolve"]),
  };
}
