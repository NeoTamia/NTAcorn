// Stateful fakes of the core routes (lot W) for the browser tests: projects, environments,
// resources, variables, domains, deployments with their events and logs, restart and stop, and the
// sign-in of lot U as Better Auth would answer it (sessions in a cookie, TOTP, backup codes, OAuth).
// Everything lives in memory and is reset through POST /__e2e/reset; a deployment stays in flight
// until POST /__e2e/deployments/:id/finish, so a test can act while it runs (NTA-44).
import {
  AcornError,
  DEFAULT_ORGANIZATION_ID,
  type AuthConfig,
  type Authenticator,
  type CurrentPrincipal,
  type Deployment,
  type DeploymentDetail,
  type DeploymentEvent,
  type DeploymentStatus,
  type Domain,
  type EffectiveConfigView,
  type Environment,
  type LogLine,
  type Organization,
  type Principal,
  type Project,
  type Resource,
  type User,
  type Variable,
  type VariableInput,
} from "@neotamia/ntacorn-contracts";
import { sseResponse } from "../../../api/src/control-plane/logs";
import * as fixtures from "../fixtures/api";
import { E2E_BACKUP_CODE, E2E_PASSWORD, E2E_TOTP_CODE } from "./token";

const SESSION_COOKIE = "e2e_session";
const TWO_FACTOR_COOKIE = "e2e_two_factor";

const organization: Organization = {
  id: DEFAULT_ORGANIZATION_ID,
  slug: "default",
  name: "Default",
  createdAt: new Date("2026-12-20T09:00:00Z"),
  updatedAt: new Date("2026-12-20T09:00:00Z"),
};

interface FakeUser extends User {
  totp: boolean;
}

function makeUsers(): FakeUser[] {
  const at = new Date("2026-12-20T09:00:00Z");
  const base = { emailVerified: true, createdAt: at, updatedAt: at, projectRoles: [] };
  return [
    {
      ...base,
      id: "0194f5a0-0000-7000-8000-0000000000a1",
      email: "owner@example.com",
      name: "Olivia Owner",
      role: "owner",
      twoFactorEnabled: false,
      totp: false,
    },
    {
      ...base,
      id: "0194f5a0-0000-7000-8000-0000000000a2",
      email: "admin@example.com",
      name: "Adam Admin",
      role: "admin",
      twoFactorEnabled: true,
      totp: true,
    },
    {
      ...base,
      id: "0194f5a0-0000-7000-8000-0000000000a3",
      email: "viewer@example.com",
      name: "Vera Viewer",
      role: "member",
      twoFactorEnabled: false,
      totp: false,
      projectRoles: [{ projectId: fixtures.ids.project, role: "viewer" }],
    },
  ];
}

interface StoredVariable {
  key: string;
  value: string;
  isSecret: boolean;
  updatedAt: Date;
}

type Scope = { resourceId: string } | { environmentId: string; profile?: "default" | "preview" | undefined };

const clone = <T>(value: T): T => structuredClone(value);
const hash = (value: unknown): string => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
const LIVE = new Set<DeploymentStatus>(["queued", "preparing", "building", "starting", "verifying"]);

function initialState() {
  const environments = [...clone(fixtures.environments), clone(fixtures.previewEnvironment)];
  const resources = clone(fixtures.resources);
  // The web resource runs revision 3; the API resource is deploying its first revision.
  const deployments: DeploymentDetail[] = clone(fixtures.deployments);
  const variables = new Map<string, StoredVariable[]>([
    [
      `resource:${fixtures.ids.web}`,
      [
        { key: "LOG_LEVEL", value: "info", isSecret: false, updatedAt: new Date("2026-12-24T12:00:00Z") },
        {
          key: "SESSION_SECRET",
          value: "e2e-session-secret",
          isSecret: true,
          updatedAt: new Date("2026-12-24T12:00:00Z"),
        },
      ],
    ],
    [
      `environment:${fixtures.ids.production}:default`,
      [{ key: "REGION", value: "eu-west", isSecret: false, updatedAt: new Date("2026-12-24T12:00:00Z") }],
    ],
  ]);
  return {
    projects: [clone(fixtures.project)],
    environments,
    resources,
    deployments,
    events: clone(fixtures.events) as DeploymentEvent[],
    variables,
    domains: clone(fixtures.domains),
    users: makeUsers(),
    sessions: new Map<string, string>(),
    runtimeLogs: new Map<string, LogLine[]>([
      [fixtures.ids.web, [{ at: "2026-12-25T09:00:00Z", stream: "stdout", service: "web", line: "Listening on :80" }]],
    ]),
    restarts: [] as string[],
    /** M4-B: owners and admins without a second factor get TWO_FACTOR_REQUIRED on v1 routes. */
    requireTwoFactor: false,
    stops: [] as string[],
    nextEventId: 100,
  };
}

/** The active revisions match their resource at start, so a change made by a test is the only pending one. */
function seeded() {
  const fresh = initialState();
  state = fresh;
  for (const deployment of fresh.deployments) {
    if (deployment.status === "active") deployment.specHash = currentConfig(resourceOf(deployment.resourceId)).hash;
  }
  return fresh;
}

let state: ReturnType<typeof initialState>;

function found<T>(
  item: T | undefined,
  code:
    "PROJECT_NOT_FOUND" | "ENVIRONMENT_NOT_FOUND" | "RESOURCE_NOT_FOUND" | "DEPLOYMENT_NOT_FOUND" | "DOMAIN_NOT_FOUND"
): T {
  if (item === undefined) throw new AcornError(code, "Not found");
  return item;
}

const resourceOf = (id: string) =>
  found(
    state.resources.find(item => item.id === id),
    "RESOURCE_NOT_FOUND"
  );
const environmentOf = (id: string) =>
  found(
    state.environments.find(item => item.id === id),
    "ENVIRONMENT_NOT_FOUND"
  );
const deploymentOf = (id: string) =>
  found(
    state.deployments.find(item => item.id === id),
    "DEPLOYMENT_NOT_FOUND"
  );

function scopeKey(scope: Scope): string {
  return "resourceId" in scope
    ? `resource:${scope.resourceId}`
    : `environment:${scope.environmentId}:${scope.profile ?? "default"}`;
}

function listVariables(scope: Scope): { items: Variable[] } {
  const profile = "resourceId" in scope ? undefined : (scope.profile ?? "default");
  return {
    items: (state.variables.get(scopeKey(scope)) ?? []).map(variable => ({
      key: variable.key,
      isSecret: variable.isSecret,
      ...(variable.isSecret ? {} : { value: variable.value }),
      ...(profile ? { profile } : {}),
      updatedAt: variable.updatedAt,
    })),
  };
}

function replaceVariables(scope: Scope, inputs: VariableInput[]): { items: Variable[] } {
  const previous = new Map((state.variables.get(scopeKey(scope)) ?? []).map(variable => [variable.key, variable]));
  const now = new Date();
  const next = inputs.map(input => {
    const stored = previous.get(input.key);
    if (input.value === undefined) {
      if (!stored?.isSecret) throw new AcornError("VALIDATION_ERROR", `${input.key} needs a value`);
      return { ...stored, isSecret: true };
    }
    const unchanged = stored && stored.value === input.value && stored.isSecret === Boolean(input.isSecret);
    return {
      key: input.key,
      value: input.value,
      isSecret: Boolean(input.isSecret),
      updatedAt: unchanged ? stored.updatedAt : now,
    };
  });
  state.variables.set(scopeKey(scope), next);
  return listVariables(scope);
}

/** What a deployment of the resource would run with now: its spec and its merged variables. */
function currentConfig(resource: Resource) {
  const environment = environmentOf(resource.environmentId);
  const merged = new Map<string, StoredVariable>();
  for (const variable of state.variables.get(`environment:${environment.id}:default`) ?? [])
    merged.set(variable.key, variable);
  for (const variable of state.variables.get(`resource:${resource.id}`) ?? []) merged.set(variable.key, variable);
  const variables = [...merged.values()].map(variable =>
    variable.isSecret
      ? { name: variable.key, secretRef: { provider: "local" as const, key: variable.key.toLowerCase() } }
      : { name: variable.key, value: variable.value }
  );
  return {
    spec: resource.spec,
    variables,
    hash: hash({ spec: resource.spec, variables: [...merged.values()].map(v => [v.key, v.value, v.isSecret]) }),
  };
}

function activeOf(resourceId: string) {
  return state.deployments.find(item => item.resourceId === resourceId && item.status === "active");
}

function effectiveConfig(resourceId: string): EffectiveConfigView {
  const resource = resourceOf(resourceId);
  const current = currentConfig(resource);
  const active = activeOf(resourceId);
  return {
    config: {
      ...clone(fixtures.effectiveConfig.config),
      resource: resource.spec,
      variables: current.variables,
      conflicts: resourceId === fixtures.ids.web ? clone(fixtures.effectiveConfig.config.conflicts) : [],
    },
    currentSpecHash: current.hash,
    ...(active?.specHash ? { activeSpecHash: active.specHash } : {}),
    pendingChanges: active ? active.specHash !== current.hash : false,
  };
}

function pushEvent(deploymentId: string, event: Omit<DeploymentEvent, "id" | "deploymentId" | "at">) {
  state.events.push({ id: state.nextEventId++, deploymentId, at: new Date(), ...event });
}

function transition(deployment: DeploymentDetail, toStatus: DeploymentStatus) {
  pushEvent(deployment.id, { type: "status_changed", fromStatus: deployment.status, toStatus });
  deployment.status = toStatus;
}

function enqueue(
  resource: Resource,
  input: Partial<DeploymentDetail> & Pick<DeploymentDetail, "trigger" | "triggeredBy">
): Deployment {
  const revision =
    Math.max(0, ...state.deployments.filter(item => item.resourceId === resource.id).map(item => item.revision)) + 1;
  const now = new Date();
  const source = "source" in resource.spec ? resource.spec.source : undefined;
  const deployment: DeploymentDetail = {
    id: crypto.randomUUID(),
    resourceId: resource.id,
    revision,
    status: "queued",
    sourceRef:
      source?.kind === "image"
        ? { kind: "image", image: source.image }
        : { kind: "git", url: source?.kind === "git" ? source.repository.url : "unknown" },
    specHash: currentConfig(resource).hash,
    queuedAt: now,
    startedAt: now,
    ...input,
  };
  if (deployment.sourceRef.kind === "image") deployment.artifact ??= { imageRef: deployment.sourceRef.image };
  state.deployments.push(deployment);
  pushEvent(deployment.id, { type: "status_changed", toStatus: "queued" });
  transition(deployment, "building");
  resource.status = "deploying";
  resource.lastRevision = revision;
  const { effectiveConfig: _config, spec: _spec, ...summary } = deployment;
  return summary;
}

/** Test control: the deployment in flight becomes active and supersedes the previous one. */
export function finishDeployment(deploymentId: string) {
  const deployment = deploymentOf(deploymentId);
  for (const other of state.deployments) {
    if (other.resourceId === deployment.resourceId && other.status === "active") {
      other.status = "superseded";
      other.finishedAt = new Date();
    }
  }
  transition(deployment, "active");
  deployment.activatedAt = new Date();
  resourceOf(deployment.resourceId).status = "running";
}

/** Test control (NTA-104): a postgres database in production, the template of the previews. */
export function addDatabase() {
  if (state.resources.some(item => item.id === fixtures.ids.database)) return;
  state.resources.push({
    id: fixtures.ids.database,
    environmentId: fixtures.ids.production,
    slug: "db",
    name: "Database",
    type: "database",
    status: "running",
    spec: { type: "database", engine: "postgres", version: "17" },
    specVersion: 1,
    lastRevision: 1,
    createdAt: new Date("2026-12-26T09:00:00Z"),
    updatedAt: new Date("2026-12-26T09:00:00Z"),
  });
}

export function requireTwoFactor() {
  state.requireTwoFactor = true;
}

export function resetState() {
  seeded();
}

export function inspectState() {
  return {
    restarts: state.restarts,
    stops: state.stops,
    deployments: state.deployments.map(({ id, resourceId, revision, status, specHash }) => ({
      id,
      resourceId,
      revision,
      status,
      specHash,
    })),
  };
}

seeded();

const strip = ({ effectiveConfig: _config, spec: _spec, ...summary }: DeploymentDetail): Deployment => summary;

/** What the subject loader of lot V's guard reads (authz/subjects.ts). */
export const authzRepositories = {
  environments: { findById: async (id: string) => state.environments.find(item => item.id === id) },
  resources: { findById: async (id: string) => state.resources.find(item => item.id === id) },
  domains: { findById: async (id: string) => state.domains.find(item => item.id === id) },
  deployTriggers: { findById: async (id: string) => fixtures.triggers.find(item => item.id === id) },
};
export const authzStore = { get: async (id: string) => state.deployments.find(item => item.id === id) };

export const catalog = {
  listProjects: async () => ({ items: state.projects }),
  project: async (projectId: string) =>
    found(
      state.projects.find(item => item.id === projectId),
      "PROJECT_NOT_FOUND"
    ),
  async createProject(input: { slug: string; name: string; description?: string }) {
    if (state.projects.some(item => item.slug === input.slug))
      throw new AcornError("SLUG_TAKEN", `The slug ${input.slug} is already used`);
    const now = new Date();
    const project: Project = {
      id: crypto.randomUUID(),
      slug: input.slug,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      status: "active",
      defaults: {},
      orgId: DEFAULT_ORGANIZATION_ID,
      createdAt: now,
      updatedAt: now,
    };
    state.projects.push(project);
    state.environments.push({
      id: crypto.randomUUID(),
      projectId: project.id,
      slug: "production",
      name: "Production",
      kind: "permanent",
      status: "active",
      defaults: {},
      serverId: fixtures.servers[0]!.id,
      createdAt: now,
      updatedAt: now,
    });
    return project;
  },
  async updateProject(projectId: string, input: Partial<Project>) {
    const project = await catalog.project(projectId);
    Object.assign(project, input, { updatedAt: new Date() });
    return project;
  },
  listEnvironments: async (projectId: string) => ({
    items: state.environments.filter(item => item.projectId === projectId),
  }),
  environment: async (environmentId: string) => environmentOf(environmentId),
  async createEnvironment(
    projectId: string,
    input: { slug: string; name: string; defaults?: Environment["defaults"]; serverId?: string }
  ) {
    await catalog.project(projectId);
    const now = new Date();
    const environment: Environment = {
      id: crypto.randomUUID(),
      projectId,
      slug: input.slug,
      name: input.name,
      kind: "permanent",
      status: "active",
      defaults: input.defaults ?? {},
      serverId: input.serverId ?? fixtures.servers[0]!.id,
      createdAt: now,
      updatedAt: now,
    };
    state.environments.push(environment);
    return environment;
  },
  async updateEnvironment(environmentId: string, input: Partial<Environment>) {
    const environment = environmentOf(environmentId);
    Object.assign(environment, input, { updatedAt: new Date() });
    return environment;
  },
  listResources: async (environmentId: string) => ({
    items: state.resources.filter(item => item.environmentId === environmentId),
  }),
  resource: async (resourceId: string) => resourceOf(resourceId),
  async createResource(environmentId: string, input: { slug: string; name: string; spec: Resource["spec"] }) {
    environmentOf(environmentId);
    const now = new Date();
    const resource: Resource = {
      id: crypto.randomUUID(),
      environmentId,
      slug: input.slug,
      name: input.name,
      type: input.spec.type,
      status: "idle",
      spec: input.spec,
      specVersion: 1,
      lastRevision: 0,
      createdAt: now,
      updatedAt: now,
    };
    state.resources.push(resource);
    return resource;
  },
  async updateResource(resourceId: string, input: { name?: string; spec?: Resource["spec"] }, ifMatch: string) {
    const resource = resourceOf(resourceId);
    if (Number(ifMatch.replaceAll('"', "")) !== resource.specVersion)
      throw new AcornError("SPEC_VERSION_CONFLICT", "The resource changed since it was read");
    Object.assign(resource, input, { specVersion: resource.specVersion + 1, updatedAt: new Date() });
    return resource;
  },
  effectiveConfig: async (resourceId: string) => effectiveConfig(resourceId),
  listVariables: async (scope: Scope) => listVariables(scope),
  replaceVariables: async (scope: Scope, inputs: VariableInput[]) => replaceVariables(scope, inputs),
  listDomains: async (resourceId: string) => ({ items: state.domains.filter(item => item.resourceId === resourceId) }),
  async attachDomain(resourceId: string, input: Partial<Domain> & { host: string }) {
    resourceOf(resourceId);
    if (input.primary) for (const other of state.domains) if (other.resourceId === resourceId) other.primary = false;
    const now = new Date();
    const domain: Domain = {
      id: crypto.randomUUID(),
      resourceId,
      host: input.host,
      origin: "custom",
      primary: Boolean(input.primary),
      redirectPermanent: input.redirectPermanent ?? true,
      ...(input.tls ? { tls: input.tls } : {}),
      ...(input.redirectTo ? { redirectTo: input.redirectTo } : {}),
      certificate: { status: "pending" },
      createdAt: now,
      updatedAt: now,
    };
    state.domains.push(domain);
    return domain;
  },
  async updateDomain(
    domainId: string,
    input: { tls?: Domain["tls"] | null; primary?: boolean; redirectTo?: string | null; redirectPermanent?: boolean }
  ) {
    const domain = found(
      state.domains.find(item => item.id === domainId),
      "DOMAIN_NOT_FOUND"
    );
    if (input.primary)
      for (const other of state.domains)
        if (other.resourceId === domain.resourceId) other.primary = other.id === domainId;
    if (input.tls === null) delete domain.tls;
    else if (input.tls) domain.tls = input.tls;
    if (input.redirectTo === null) delete domain.redirectTo;
    else if (input.redirectTo) domain.redirectTo = input.redirectTo;
    if (input.redirectPermanent !== undefined) domain.redirectPermanent = input.redirectPermanent;
    domain.updatedAt = new Date();
    return domain;
  },
  async detachDomain(domainId: string) {
    state.domains = state.domains.filter(item => item.id !== domainId);
    return { status: "accepted" as const };
  },
};

export const deployments = {
  async list(resourceId: string) {
    resourceOf(resourceId);
    return { items: state.deployments.filter(item => item.resourceId === resourceId).map(strip) };
  },
  get: async (deploymentId: string) => deploymentOf(deploymentId),
  async create(resourceId: string, input: { trigger?: "manual" | "cli" | "api" }, principal: Principal) {
    return enqueue(resourceOf(resourceId), { trigger: input.trigger ?? "manual", triggeredBy: principal.subject });
  },
  async cancel(deploymentId: string) {
    const deployment = deploymentOf(deploymentId);
    if (!LIVE.has(deployment.status))
      throw new AcornError("DEPLOYMENT_STATE_CONFLICT", "The deployment is not in flight");
    transition(deployment, "cancelled");
    deployment.finishedAt = new Date();
    resourceOf(deployment.resourceId).status = activeOf(deployment.resourceId) ? "running" : "idle";
    return strip(deployment);
  },
  async rollback(deploymentId: string, principal: Principal) {
    const target = deploymentOf(deploymentId);
    return enqueue(resourceOf(target.resourceId), {
      trigger: "rollback",
      triggeredBy: principal.subject,
      rollbackOf: target.id,
      ...(target.specHash ? { specHash: target.specHash } : {}),
      ...(target.artifact ? { artifact: target.artifact } : {}),
    });
  },
  events: async (deploymentId: string) => ({ items: state.events.filter(item => item.deploymentId === deploymentId) }),
  async logs(
    deploymentId: string,
    query: { stream?: "build" | "runtime"; follow?: boolean },
    headers: Record<string, string> = {}
  ) {
    const deployment = deploymentOf(deploymentId);
    const runtime = query.stream === "runtime";
    async function* lines(signal: AbortSignal): AsyncGenerator<LogLine> {
      if (runtime) {
        let index = 0;
        while (!signal.aborted) {
          const all = state.runtimeLogs.get(deployment.resourceId) ?? [];
          while (index < all.length) yield all[index++]!;
          if (!query.follow) return;
          // oxlint-disable-next-line no-await-in-loop -- polls the fake runtime log until the reader leaves
          await Bun.sleep(200);
        }
        return;
      }
      const at = new Date().toISOString();
      yield { at, stream: "build", line: `Building revision ${deployment.revision}` };
      yield { at, stream: "build", line: "Pulling traefik/whoami:v1.10" };
      if (!query.follow) return;
      yield { at, stream: "build", line: "Waiting for the containers to report healthy" };
      // oxlint-disable-next-line no-await-in-loop -- waits for the test to finish the deployment
      while (!signal.aborted && LIVE.has(deployment.status)) await Bun.sleep(200);
      yield {
        at: new Date().toISOString(),
        stream: "build",
        line: `Revision ${deployment.revision} is ${deployment.status}`,
      };
    }
    return sseResponse(lines, headers);
  },
  async restart(resourceId: string) {
    const resource = resourceOf(resourceId);
    state.restarts.push(resourceId);
    const log = state.runtimeLogs.get(resourceId) ?? [];
    const at = new Date().toISOString();
    log.push(
      { at, stream: "stdout", service: resource.slug, line: "Received SIGTERM, restarting" },
      { at, stream: "stdout", service: resource.slug, line: "Listening on :80" }
    );
    state.runtimeLogs.set(resourceId, log);
    return { status: "accepted" as const };
  },
  async stop(resourceId: string) {
    const resource = resourceOf(resourceId);
    state.stops.push(resourceId);
    resource.status = "stopped";
    const active = activeOf(resourceId);
    if (active) active.status = "stopped";
    return { status: "accepted" as const };
  },
};

// Sign-in (lot U), as Better Auth answers it.

function cookies(request: Request): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name) map.set(name, rest.join("="));
  }
  return map;
}

const cookie = (name: string, value: string, maxAge = 3600) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

function userOfSession(request: Request): FakeUser | undefined {
  const id = state.sessions.get(cookies(request).get(SESSION_COOKIE) ?? "");
  return state.users.find(user => user.id === id);
}

function principalOf(user: FakeUser): Principal {
  return {
    subject: user.id,
    kind: "user",
    orgId: DEFAULT_ORGANIZATION_ID,
    scopes: ["*"],
    userId: user.id,
    roles: [user.role],
    projectRoles: user.projectRoles,
  };
}

/** firstOf(sessionAuth, staticTokenAuth), as lot U composes them. */
export function sessionThen(next: Authenticator): Authenticator {
  return {
    async authenticate(request) {
      const user = userOfSession(request);
      if (user && state.requireTwoFactor && !user.totp && (user.role === "owner" || user.role === "admin"))
        throw new AcornError("TWO_FACTOR_REQUIRED", "Enable a second factor first");
      return user ? principalOf(user) : next.authenticate(request);
    },
  };
}

const publicUser = ({ totp: _totp, ...user }: FakeUser): User => user;

export function createFakeAuth(options: { webOrigin: string; apiOrigin: string }) {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const response = new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
    response.headers.set("access-control-allow-origin", options.webOrigin);
    response.headers.set("access-control-allow-credentials", "true");
    return response;
  };
  function openSession(user: FakeUser, extra: Record<string, string> = {}) {
    const id = crypto.randomUUID();
    state.sessions.set(id, user.id);
    const response = json(200, { redirect: false, token: id, user: publicUser(user) }, extra);
    response.headers.append("set-cookie", cookie(SESSION_COOKIE, id));
    response.headers.append("set-cookie", cookie(TWO_FACTOR_COOKIE, "", 0));
    return response;
  }

  return {
    async handle(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname.replace(/^\/api\/v1\/auth/, "");
      const body =
        request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
      switch (path) {
        case "/sign-in/email": {
          const user = state.users.find(item => item.email === String(body.email).toLowerCase());
          if (!user || body.password !== E2E_PASSWORD)
            return json(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" });
          if (user.totp) {
            const response = json(200, { twoFactorRedirect: true, twoFactorMethods: ["totp"] });
            response.headers.append("set-cookie", cookie(TWO_FACTOR_COOKIE, user.id, 600));
            return response;
          }
          return openSession(user);
        }
        case "/two-factor/verify-totp":
        case "/two-factor/verify-backup-code": {
          const user = state.users.find(item => item.id === cookies(request).get(TWO_FACTOR_COOKIE));
          if (!user) return json(401, { code: "INVALID_TWO_FACTOR_COOKIE", message: "Sign in again" });
          const expected = path.endsWith("totp") ? E2E_TOTP_CODE : E2E_BACKUP_CODE;
          if (body.code !== expected) return json(401, { code: "INVALID_CODE", message: "Invalid code" });
          return openSession(user);
        }
        case "/sign-in/social": {
          const callback = String(body.callbackURL ?? "");
          return json(200, {
            redirect: true,
            url: `${options.apiOrigin}/__e2e/oauth?provider=${encodeURIComponent(String(body.provider))}&callback=${encodeURIComponent(callback)}`,
          });
        }
        case "/sign-out": {
          state.sessions.delete(cookies(request).get(SESSION_COOKIE) ?? "");
          const response = json(200, { success: true });
          response.headers.append("set-cookie", cookie(SESSION_COOKIE, "", 0));
          return response;
        }
        case "/get-session": {
          const user = userOfSession(request);
          return json(200, user ? { user: publicUser(user) } : null);
        }
        case "/passkey/list-user-passkeys":
          return json(200, []);
        default:
          return json(404, { code: "NOT_FOUND", message: "Not found" });
      }
    },
    /** GET /__e2e/oauth: the provider's consent, granted at once to the owner. */
    oauth(request: Request): Response {
      const url = new URL(request.url);
      const owner = state.users[0]!;
      const id = crypto.randomUUID();
      state.sessions.set(id, owner.id);
      const callback = url.searchParams.get("callback") ?? options.webOrigin;
      const target = callback.startsWith(options.webOrigin) ? callback : options.webOrigin;
      return new Response(null, {
        status: 302,
        headers: { location: target, "set-cookie": cookie(SESSION_COOKIE, id) },
      });
    },
    config: async (): Promise<AuthConfig> => ({
      emailPassword: true,
      passkeys: true,
      registrationEnabled: false,
      requireTwoFactorForAdmins: false,
      bootstrapRequired: false,
      providers: [
        { id: "github", kind: "github", name: "GitHub" },
        { id: "ntauth", kind: "oidc", name: "NTAuth" },
      ],
    }),
    async me(principal: Principal): Promise<CurrentPrincipal> {
      const user = state.users.find(item => item.id === principal.userId);
      return { principal, organization, ...(user ? { user: publicUser(user) } : {}) };
    },
    approveDeviceLogin: async () => ({ status: "accepted" as const }),
  };
}
