import type { VariableInput } from "@neotamia/ntacorn-contracts";
import {
  AcornError,
  LOCAL_SERVER_ID,
  type CreateEnvironment,
  type CreateServer,
  type Domain,
  type Environment,
  type Project,
  type Resource,
  type Server,
  type UpdateEnvironment,
} from "@neotamia/ntacorn-contracts";
// The real API app, served in memory: the CLI meets its route schemas, validation and problem
// documents. Lot M implements the server services; until then these fakes stand in for them, as in
// apps/api/tests/unit/app.test.ts. The API only exports its types, hence the relative imports.
import { createApp } from "../../../../api/src/app";
import { createAuditService } from "../../../../api/src/audit/service";
import { createStaticTokenAuthenticator } from "../../../../api/src/auth/static-token";
import { createAuthzService } from "../../../../api/src/authz/service";
import type { ControlPlane } from "../../../../api/src/control-plane";

export const TOKEN = "t".repeat(40);
const NOW = new Date("2026-12-25T10:00:00.000Z");

let counter = 0;
const uuid = () => `0194f5a0-0000-7000-8000-${String(++counter).padStart(12, "0")}`;

export interface FakeState {
  servers: Server[];
  projects: Project[];
  environments: Environment[];
  resources: Resource[];
  domains: Domain[];
  /** Environments with an active or running deployment (I20). */
  busy: Set<string>;
  /** Join tokens handed out, newest last. */
  tokens: string[];
  /** GET /servers answers 501, as on `dev` before lot M. */
  serversUnavailable: boolean;
  /** Variables by environment or resource id, as the API returns them (no secret value). */
  variables?: Map<string, VariableInput[]>;
}

export const localServer = (): Server => ({
  id: LOCAL_SERVER_ID,
  slug: "local",
  name: "Local",
  kind: "local",
  status: "online",
  agentVersion: "0.1.0",
  dockerVersion: "27.3.1",
  lastSeenAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
});

export function createState(): FakeState {
  const project: Project = {
    id: uuid(),
    slug: "shop",
    name: "Shop",
    status: "active",
    defaults: {},
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    servers: [localServer()],
    projects: [project],
    environments: [environment(project.id, "production", LOCAL_SERVER_ID)],
    resources: [],
    domains: [],
    busy: new Set(),
    tokens: [],
    serversUnavailable: false,
  };
}

function environment(projectId: string, slug: string, serverId: string, name = slug): Environment {
  return {
    id: uuid(),
    projectId,
    slug,
    name,
    kind: "permanent",
    status: "active",
    defaults: {},
    serverId,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function addServer(state: FakeState, slug: string, fields: Partial<Server> = {}): Server {
  const server: Server = {
    id: uuid(),
    slug,
    name: slug,
    kind: "remote",
    status: "pending",
    createdAt: NOW,
    updatedAt: NOW,
    ...fields,
  };
  state.servers.push(server);
  return server;
}

export function addResource(state: FakeState, environmentId: string, slug: string): Resource {
  const resource: Resource = {
    id: uuid(),
    environmentId,
    slug,
    name: slug,
    type: "application",
    status: "idle",
    spec: { type: "application", source: { kind: "image", image: "traefik/whoami" }, exposure: { http: { port: 80 } } },
    specVersion: 1,
    lastRevision: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
  state.resources.push(resource);
  return resource;
}

function find<T extends { id: string }>(items: T[], id: string, code: "SERVER_NOT_FOUND" | "PROJECT_NOT_FOUND"): T {
  const item = items.find(entry => entry.id === id);
  if (!item) throw new AcornError(code, `${id} not found`);
  return item;
}

function fakeControlPlane(state: FakeState, extra: Partial<ControlPlane>): ControlPlane {
  const environmentById = (id: string) => {
    const found = state.environments.find(item => item.id === id);
    if (!found) throw new AcornError("ENVIRONMENT_NOT_FOUND", `Environment ${id} not found`);
    return found;
  };
  const issueToken = () => {
    const joinToken = `join-${crypto.randomUUID()}-${crypto.randomUUID()}`;
    state.tokens.push(joinToken);
    return {
      joinToken,
      joinCommand: `ACORN_JOIN_TOKEN=${joinToken} ACORN_CONTROL_PLANE_URL=https://acorn.test docker compose up -d`,
      expiresAt: new Date(NOW.getTime() + 3_600_000),
    };
  };
  /** I21: a project with one shared network keeps all its environments on one server. */
  const checkNetworkScope = (projectId: string, serverId: string, except?: string) => {
    const project = find(state.projects, projectId, "PROJECT_NOT_FOUND");
    if (project.defaults.network?.scope !== "project") return;
    const others = state.environments.filter(item => item.projectId === projectId && item.id !== except);
    if (others.some(item => item.serverId !== serverId))
      throw new AcornError("NETWORK_SCOPE_SPANS_SERVERS", `Project ${project.slug} would span several servers`);
  };

  const servers = {
    async list() {
      if (state.serversUnavailable) throw new AcornError("NOT_IMPLEMENTED", "Remote servers are not implemented yet");
      return { items: state.servers };
    },
    async create(input: CreateServer) {
      if (state.servers.some(item => item.slug === input.slug))
        throw new AcornError("SLUG_TAKEN", `The server slug "${input.slug}" is already used`);
      const server = addServer(state, input.slug, {
        name: input.name,
        ...(input.baseDomain ? { baseDomain: input.baseDomain } : {}),
      });
      return { server, ...issueToken() };
    },
    get: async (serverId: string) => find(state.servers, serverId, "SERVER_NOT_FOUND"),
    async remove(serverId: string) {
      const server = find(state.servers, serverId, "SERVER_NOT_FOUND");
      const used = state.environments.filter(item => item.serverId === serverId).length;
      if (used > 0) throw new AcornError("SERVER_IN_USE", `${used} environment(s) still use server ${server.slug}`);
      server.status = "removing";
      return { status: "accepted" as const };
    },
    async rotateJoinToken(serverId: string) {
      find(state.servers, serverId, "SERVER_NOT_FOUND");
      return issueToken();
    },
  };

  const catalog = {
    listProjects: async () => ({ items: state.projects }),
    async listEnvironments(projectId: string) {
      find(state.projects, projectId, "PROJECT_NOT_FOUND");
      return { items: state.environments.filter(item => item.projectId === projectId) };
    },
    async createEnvironment(projectId: string, input: CreateEnvironment) {
      const serverId = input.serverId ?? LOCAL_SERVER_ID;
      find(state.servers, serverId, "SERVER_NOT_FOUND");
      checkNetworkScope(projectId, serverId);
      const created = environment(projectId, input.slug, serverId, input.name);
      state.environments.push(created);
      return created;
    },
    async updateEnvironment(environmentId: string, input: UpdateEnvironment) {
      const target = environmentById(environmentId);
      if (input.serverId !== undefined && input.serverId !== target.serverId) {
        find(state.servers, input.serverId, "SERVER_NOT_FOUND");
        if (state.busy.has(environmentId))
          throw new AcornError("ENVIRONMENT_HAS_DEPLOYMENTS", `Environment ${target.slug} has an active deployment`);
        checkNetworkScope(target.projectId, input.serverId, environmentId);
        target.serverId = input.serverId;
      }
      if (input.name !== undefined) target.name = input.name;
      return target;
    },
    listResources: async (environmentId: string) => ({
      items: state.resources.filter(item => item.environmentId === environmentId),
    }),
    listDomains: async (resourceId: string) => ({
      items: state.domains.filter(item => item.resourceId === resourceId),
    }),
    async listVariables(scope: { environmentId?: string; resourceId?: string }) {
      const stored: VariableInput[] =
        (state.variables ??= new Map<string, VariableInput[]>()).get(scope.resourceId ?? scope.environmentId ?? "") ??
        [];
      return {
        items: stored.map(variable => {
          const secret = variable.isSecret === true || variable.secretRef !== undefined;
          return {
            key: variable.key,
            isSecret: secret,
            profile: "default" as const,
            ...(secret ? {} : { value: variable.value }),
            ...(variable.secretRef ? { secretRef: variable.secretRef } : {}),
            ...(variable.mountPath ? { mountPath: variable.mountPath } : {}),
            updatedAt: NOW,
          };
        }),
      };
    },
    async replaceVariables(scope: { environmentId?: string; resourceId?: string }, input: VariableInput[]) {
      (state.variables ??= new Map<string, VariableInput[]>()).set(
        scope.resourceId ?? scope.environmentId ?? "",
        input
      );
      return this.listVariables(scope);
    },
  };

  const deployments = {
    /** I24: an offline server fails the deployment at once. */
    async create(resourceId: string) {
      const resource = state.resources.find(item => item.id === resourceId);
      if (!resource) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
      const server = state.servers.find(item => item.id === environmentById(resource.environmentId).serverId);
      if (server?.status === "offline") throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} is offline`);
      throw new AcornError("NOT_IMPLEMENTED", "Deployments are not part of this fake");
    },
  };

  // The guard (M4): the administrator token is decided without loading subjects, and the audit
  // events of the routes go nowhere.
  const authz = createAuthzService({ repositories: {}, store: {} } as never);
  const audit = createAuditService({
    repositories: { auditEvents: { record: async () => undefined } },
    log: () => undefined,
  } as never);

  // Only what these tests reach; anything else fails loudly.
  return { servers, catalog, deployments, authz, audit, ...extra } as unknown as ControlPlane;
}

/**
 * A fetch served by the API app over the fake control plane, for `Io.fetcher`. `extra` adds or
 * replaces services, such as the fake Git service of fake-git.ts.
 */
export function createInMemoryApi(state: FakeState, extra: Partial<ControlPlane> = {}): typeof fetch {
  const app = createApp({
    corsOrigins: [],
    isDatabaseReady: async () => true,
    authenticator: createStaticTokenAuthenticator(TOKEN),
    controlPlane: fakeControlPlane(state, extra),
  });
  return (async (input: RequestInfo | URL, init?: RequestInit) => app.handle(new Request(input, init))) as typeof fetch;
}
