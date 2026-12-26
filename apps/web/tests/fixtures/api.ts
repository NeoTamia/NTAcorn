import {
  LOCAL_SERVER_ID,
  type DeployTrigger,
  type DeploymentDetail,
  type DeploymentEvent,
  type Domain,
  type EffectiveConfigView,
  type Environment,
  type GitApp,
  type GitInstallation,
  type Preview,
  type PreviewPolicy,
  type Project,
  type RepositoryLink,
  type Resource,
  type Server,
  type Variable,
} from "@neotamia/ntacorn-contracts";

// Fake API data shaped by the contracts, for unit tests and for previewing the UI against a stub
// server while lot F implements the routes.

const at = (iso: string) => new Date(iso);

export const ids = {
  project: "0194f5a0-0000-7000-8000-000000000001",
  production: "0194f5a0-0000-7000-8000-000000000002",
  staging: "0194f5a0-0000-7000-8000-000000000003",
  web: "0194f5a0-0000-7000-8000-000000000004",
  api: "0194f5a0-0000-7000-8000-000000000005",
  deployment1: "0194f5a0-0000-7000-8000-000000000011",
  deployment2: "0194f5a0-0000-7000-8000-000000000012",
  deployment3: "0194f5a0-0000-7000-8000-000000000013",
  node2: "0194f5a0-0000-7000-8000-000000000031",
  node3: "0194f5a0-0000-7000-8000-000000000032",
  gitApp: "0194f5a0-0000-7000-8000-000000000041",
  installation: "0194f5a0-0000-7000-8000-000000000042",
  suspendedInstallation: "0194f5a0-0000-7000-8000-000000000043",
  link: "0194f5a0-0000-7000-8000-000000000044",
  branchTrigger: "0194f5a0-0000-7000-8000-000000000045",
  tagTrigger: "0194f5a0-0000-7000-8000-000000000046",
  preview12: "0194f5a0-0000-7000-8000-000000000047",
  // NTA-104: the postgres database a test adds (POST /__e2e/database), its backup policy and run.
  database: "0194f5a0-0000-7000-8000-000000000081",
  backupDestination: "0194f5a0-0000-7000-8000-000000000082",
  backupPolicy: "0194f5a0-0000-7000-8000-000000000083",
  backupRun: "0194f5a0-0000-7000-8000-000000000084",
} as const;

export const project: Project = {
  id: ids.project,
  slug: "shop",
  name: "Shop",
  description: "Storefront and its order API.",
  status: "active",
  defaults: { network: { scope: "environment" } },
  source: { url: "https://github.com/neotamia/shop", ref: "main" },
  createdAt: at("2026-12-20T09:12:00Z"),
  updatedAt: at("2026-12-24T16:40:00Z"),
};

export const environments: Environment[] = [
  {
    id: ids.staging,
    projectId: ids.project,
    slug: "staging",
    name: "Staging",
    kind: "permanent",
    status: "active",
    defaults: {},
    serverId: ids.node2,
    createdAt: at("2026-12-21T10:00:00Z"),
    updatedAt: at("2026-12-21T10:00:00Z"),
  },
  {
    id: ids.production,
    projectId: ids.project,
    slug: "production",
    name: "Production",
    kind: "permanent",
    status: "active",
    defaults: { tls: { strategy: "auto_http01" } },
    serverId: LOCAL_SERVER_ID,
    createdAt: at("2026-12-20T09:12:00Z"),
    updatedAt: at("2026-12-20T09:12:00Z"),
  },
];

export const servers: Server[] = [
  {
    id: LOCAL_SERVER_ID,
    slug: "local",
    name: "Local",
    kind: "local",
    status: "online",
    agentVersion: "0.1.0",
    dockerVersion: "27.3.1",
    lastSeenAt: at("2026-12-25T09:59:45Z"),
    createdAt: at("2026-12-20T09:00:00Z"),
    updatedAt: at("2026-12-25T09:59:45Z"),
  },
  {
    id: ids.node2,
    slug: "node-2",
    name: "Node 2",
    kind: "remote",
    status: "online",
    endpoint: "https://10.0.0.2:7443",
    baseDomain: "node-2.example.com",
    certificateFingerprint: "3f6c1d2e9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d",
    certificateExpiresAt: at("2027-03-21T10:00:00Z"),
    agentVersion: "0.2.0",
    dockerVersion: "28.0.1",
    lastSeenAt: at("2026-12-25T09:59:50Z"),
    createdAt: at("2026-12-21T09:00:00Z"),
    updatedAt: at("2026-12-25T09:59:50Z"),
  },
  {
    id: ids.node3,
    slug: "node-3",
    name: "Node 3",
    kind: "remote",
    status: "pending",
    createdAt: at("2026-12-25T09:00:00Z"),
    updatedAt: at("2026-12-25T09:00:00Z"),
  },
];

export const resources: Resource[] = [
  {
    id: ids.web,
    environmentId: ids.production,
    slug: "web",
    name: "Web",
    type: "application",
    status: "running",
    spec: {
      type: "application",
      source: { kind: "image", image: "traefik/whoami:v1.10" },
      exposure: { http: { port: 80 } },
    },
    specVersion: 3,
    lastRevision: 3,
    createdAt: at("2026-12-20T09:20:00Z"),
    updatedAt: at("2026-12-24T16:40:00Z"),
  },
  {
    id: ids.api,
    environmentId: ids.production,
    slug: "api",
    name: "Orders API",
    type: "application",
    status: "deploying",
    spec: {
      type: "application",
      source: { kind: "git", repository: { url: "https://github.com/neotamia/shop", ref: "main", path: "api" } },
      exposure: { http: { port: 3000 } },
    },
    specVersion: 1,
    lastRevision: 1,
    createdAt: at("2026-12-24T16:00:00Z"),
    updatedAt: at("2026-12-24T16:30:00Z"),
  },
];

const base = {
  resourceId: ids.web,
  triggeredBy: "admin",
  sourceRef: { kind: "image", image: "traefik/whoami:v1.10" },
} as const;

export const deployments: DeploymentDetail[] = [
  {
    ...base,
    id: ids.deployment3,
    revision: 3,
    status: "active",
    trigger: "rollback",
    rollbackOf: ids.deployment1,
    artifact: { imageRef: "traefik/whoami:v1.10" },
    specHash: "4f2a9c1e7b3d5a6f8e0c2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a",
    queuedAt: at("2026-12-24T16:38:00Z"),
    startedAt: at("2026-12-24T16:38:02Z"),
    activatedAt: at("2026-12-24T16:38:14Z"),
  },
  {
    ...base,
    id: ids.deployment2,
    revision: 2,
    status: "failed",
    trigger: "cli",
    error: {
      code: "HEALTHCHECK_FAILED",
      message: "The web service did not become healthy within 60s.",
      step: "verify",
    },
    queuedAt: at("2026-12-24T15:02:00Z"),
    startedAt: at("2026-12-24T15:02:01Z"),
    finishedAt: at("2026-12-24T15:03:05Z"),
  },
  {
    ...base,
    id: ids.deployment1,
    revision: 1,
    status: "superseded",
    trigger: "cli",
    artifact: { imageRef: "traefik/whoami:v1.10" },
    queuedAt: at("2026-12-20T09:21:00Z"),
    startedAt: at("2026-12-20T09:21:01Z"),
    activatedAt: at("2026-12-20T09:21:12Z"),
    finishedAt: at("2026-12-24T16:38:14Z"),
  },
];

export const events: DeploymentEvent[] = [
  { id: 1, deploymentId: ids.deployment3, at: at("2026-12-24T16:38:00Z"), type: "status_changed", toStatus: "queued" },
  {
    id: 2,
    deploymentId: ids.deployment3,
    at: at("2026-12-24T16:38:02Z"),
    type: "status_changed",
    fromStatus: "queued",
    toStatus: "preparing",
  },
  { id: 3, deploymentId: ids.deployment3, at: at("2026-12-24T16:38:02Z"), type: "step", data: { step: "resolve" } },
  {
    id: 4,
    deploymentId: ids.deployment3,
    at: at("2026-12-24T16:38:03Z"),
    type: "status_changed",
    fromStatus: "preparing",
    toStatus: "starting",
  },
  {
    id: 5,
    deploymentId: ids.deployment3,
    at: at("2026-12-24T16:38:05Z"),
    type: "log",
    data: { message: "Container acorn-shop-production-web started" },
  },
  { id: 6, deploymentId: ids.deployment3, at: at("2026-12-24T16:38:06Z"), type: "step", data: { step: "verify" } },
  {
    id: 7,
    deploymentId: ids.deployment3,
    at: at("2026-12-24T16:38:14Z"),
    type: "status_changed",
    fromStatus: "verifying",
    toStatus: "active",
  },
];

export const domains: Domain[] = [
  {
    id: "0194f5a0-0000-7000-8000-000000000021",
    resourceId: ids.web,
    host: "shop.example.com",
    origin: "custom",
    primary: true,
    redirectPermanent: true,
    certificate: { status: "pending" },
    createdAt: at("2026-12-24T10:00:00Z"),
    updatedAt: at("2026-12-24T10:00:00Z"),
  },
  {
    id: "0194f5a0-0000-7000-8000-000000000022",
    resourceId: ids.web,
    host: "web-production-shop.ntacorn.localhost",
    origin: "platform",
    primary: false,
    redirectPermanent: true,
    certificate: { status: "valid", issuer: "Caddy Local Authority", notAfter: at("2027-01-03T09:21:00Z") },
    createdAt: at("2026-12-20T09:21:00Z"),
    updatedAt: at("2026-12-20T09:21:00Z"),
  },
];

export const effectiveConfig: EffectiveConfigView = {
  currentSpecHash: "9b1c3e5a7d9f1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b1d",
  activeSpecHash: "4f2a9c1e7b3d5a6f8e0c2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a",
  pendingChanges: true,
  config: {
    schemaVersion: 1,
    resource: resources[0]!.spec,
    networkScope: "environment",
    strategy: "recreate",
    tls: { strategy: "auto_http01" },
    domains: [{ host: "web-production-shop.ntacorn.localhost", origin: "platform" }],
    variables: [
      { name: "LOG_LEVEL", value: "info" },
      { name: "SESSION_SECRET", secretRef: { provider: "local", key: "session" } },
    ],
    sources: {
      "/resource/source/image": { kind: "ui" },
      "/resource/exposure/http/port": { kind: "file", path: "/services/web/port" },
      "/networkScope": { kind: "inherited", level: "project" },
      "/strategy": { kind: "default" },
      "/tls/strategy": { kind: "inherited", level: "environment" },
    },
    conflicts: [
      {
        path: "/resource/exposure/http/port",
        precedence: "file",
        chosen: { kind: "file", path: "/services/web/port" },
        discarded: [{ kind: "ui" }],
        message: "paas.yaml sets port 80, the API set 8080",
      },
    ],
  },
};

export const variables: Variable[] = [
  { key: "LOG_LEVEL", value: "info", isSecret: false, updatedAt: at("2026-12-24T12:00:00Z") },
  { key: "RELEASE_DATE", value: "2026-01-01", isSecret: false, updatedAt: at("2026-12-24T12:00:00Z") },
  { key: "SESSION_SECRET", isSecret: true, updatedAt: at("2026-12-24T12:00:00Z") },
];

export const buildLog = [
  { at: "2026-12-24T16:38:02Z", stream: "build", line: "Pulling traefik/whoami:v1.10" },
  { at: "2026-12-24T16:38:04Z", stream: "build", line: "Image is up to date" },
];

// Git integration (M3). The App's secrets and the basic auth password never reach the API bodies.

export const gitApp: GitApp = {
  id: ids.gitApp,
  provider: "github",
  appId: 4242,
  slug: "ntacorn-shop",
  htmlUrl: "https://github.com/apps/ntacorn-shop",
  clientId: "Iv1.0123456789abcdef",
  ownerLogin: "neotamia",
  createdAt: at("2026-12-25T08:00:00Z"),
  updatedAt: at("2026-12-25T08:00:00Z"),
};

export const installations: GitInstallation[] = [
  {
    id: ids.installation,
    gitAppId: ids.gitApp,
    installationId: 101,
    accountLogin: "neotamia",
    accountType: "Organization",
    repositories: [
      {
        repoId: 9001,
        owner: "neotamia",
        repo: "shop",
        fullName: "neotamia/shop",
        private: true,
        defaultBranch: "main",
      },
      { repoId: 9002, owner: "neotamia", repo: "docs", fullName: "neotamia/docs", private: false },
    ],
    createdAt: at("2026-12-25T08:05:00Z"),
    updatedAt: at("2026-12-25T08:05:00Z"),
  },
  {
    id: ids.suspendedInstallation,
    gitAppId: ids.gitApp,
    installationId: 102,
    accountLogin: "octo",
    accountType: "User",
    suspendedAt: at("2026-12-25T09:00:00Z"),
    repositories: [],
    createdAt: at("2026-12-25T08:10:00Z"),
    updatedAt: at("2026-12-25T09:00:00Z"),
  },
];

/** The Orders API builds from the `api` directory of neotamia/shop. */
export const repositoryLink: RepositoryLink = {
  id: ids.link,
  resourceId: ids.api,
  installationId: 101,
  owner: "neotamia",
  repo: "shop",
  repoId: 9001,
  defaultBranch: "main",
  path: "api",
  createdAt: at("2026-12-25T08:20:00Z"),
  updatedAt: at("2026-12-25T08:20:00Z"),
};

export const triggers: DeployTrigger[] = [
  {
    id: ids.tagTrigger,
    resourceId: ids.api,
    kind: "tag",
    pattern: "v*",
    environmentId: ids.production,
    requireCiPass: false,
    enabled: false,
    createdAt: at("2026-12-25T08:30:00Z"),
    updatedAt: at("2026-12-25T08:30:00Z"),
  },
  {
    id: ids.branchTrigger,
    resourceId: ids.api,
    kind: "branch",
    pattern: "main",
    environmentId: ids.production,
    requireCiPass: true,
    enabled: true,
    createdAt: at("2026-12-25T08:25:00Z"),
    updatedAt: at("2026-12-25T08:25:00Z"),
  },
];

export const previewPolicy: PreviewPolicy = {
  projectId: ids.project,
  enabled: true,
  templateEnvironmentId: ids.production,
  ttl: "168h",
  basicAuth: { user: "preview" },
  requireCiPass: true,
  maxConcurrent: 5,
  updatedAt: at("2026-12-25T08:40:00Z"),
};

/** The preview environment of pull request 12 (M3-F), on the server of its template, production. */
export const previewEnvironment: Environment = {
  id: ids.preview12,
  projectId: ids.project,
  slug: "pr-12",
  name: "PR #12",
  kind: "preview",
  status: "active",
  defaults: {},
  serverId: LOCAL_SERVER_ID,
  preview: { pullRequest: 12, ref: "feature/cart", sha: "3f6c1d2e9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d" },
  expiresAt: at("2027-01-01T09:00:00Z"),
  createdAt: at("2026-12-25T09:00:00Z"),
  updatedAt: at("2026-12-25T09:00:00Z"),
};

export const previews: Preview[] = [
  {
    projectId: ids.project,
    pullRequest: 12,
    state: "active",
    slug: "pr-12",
    environmentId: ids.preview12,
    headRef: "feature/cart",
    headSha: "3f6c1d2e9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d",
    fork: false,
    url: "https://api-pr-12-shop.preview.example.com",
    expiresAt: at("2027-01-01T09:00:00Z"),
    createdAt: at("2026-12-25T09:00:00Z"),
  },
  {
    projectId: ids.project,
    pullRequest: 15,
    state: "awaiting_approval",
    slug: "pr-15",
    headRef: "patch-1",
    headSha: "9e8f7a6b5c4d3f6c1d2e9a8b7c6d5e4f3a2b1c0d",
    fork: true,
  },
];

export type FakeRoute = { status?: number; body: unknown; type?: string };

const list = (items: unknown[]): FakeRoute => ({ body: { items } });

/** Routes of the fake API by `METHOD /path` (path relative to /api/v1). */
export function fakeRoutes(): Record<string, FakeRoute> {
  const routes: Record<string, FakeRoute> = {
    "GET /projects": list([project]),
    "GET /servers": list(servers),
    [`GET /projects/${ids.project}`]: { body: project },
    [`GET /projects/${ids.project}/environments`]: list(environments),
    [`GET /environments/${ids.production}`]: { body: environments[1] },
    [`GET /environments/${ids.staging}`]: { body: environments[0] },
    [`GET /environments/${ids.production}/resources`]: list(resources),
    [`GET /environments/${ids.staging}/resources`]: list([]),
    [`GET /resources/${ids.web}/deployments`]: list(
      deployments.map(({ effectiveConfig: _c, spec: _s, ...rest }) => rest)
    ),
    [`GET /resources/${ids.web}/domains`]: list(domains),
    [`GET /resources/${ids.web}/effective-config`]: { body: effectiveConfig },
    [`GET /resources/${ids.web}/variables`]: list(variables),
    [`GET /resources/${ids.api}/deployments`]: list([]),
    [`GET /resources/${ids.api}/domains`]: list([]),
    [`GET /resources/${ids.api}/variables`]: list([]),
    "GET /git/github/app": { body: gitApp },
    "GET /git/installations": list(installations),
    [`GET /resources/${ids.api}/repository`]: { body: repositoryLink },
    [`GET /resources/${ids.api}/triggers`]: list(triggers),
    [`GET /resources/${ids.web}/triggers`]: list([]),
    [`GET /projects/${ids.project}/preview-policy`]: { body: previewPolicy },
    [`GET /projects/${ids.project}/previews`]: list(previews),
  };
  for (const resource of resources) routes[`GET /resources/${resource.id}`] = { body: resource };
  for (const server of servers) routes[`GET /servers/${server.id}`] = { body: server };
  for (const deployment of deployments) {
    routes[`GET /deployments/${deployment.id}`] = { body: deployment };
    routes[`GET /deployments/${deployment.id}/events`] = list(deployment.id === ids.deployment3 ? events : []);
    routes[`GET /deployments/${deployment.id}/logs`] = {
      type: "text/event-stream",
      body: buildLog.map(line => `data: ${JSON.stringify(line)}\n\n`).join(""),
    };
  }
  return routes;
}

export function problem(status: number, code: string, title: string): FakeRoute {
  return {
    status,
    type: "application/problem+json",
    body: { type: code.toLowerCase(), code, title, status, requestId: "req-1" },
  };
}

/**
 * A fetch that answers API v1 paths from `routes` (unknown paths get a 404 problem) and passes
 * other URLs to `fallback`. Only the path is matched, so any API base URL works.
 */
export function createFakeFetch(routes: Record<string, FakeRoute>, fallback?: typeof fetch) {
  const calls: Request[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const prefix = "/api/v1";
    if (!url.pathname.startsWith(prefix)) {
      if (fallback) return fallback(input, init);
      return new Response("Not found", { status: 404 });
    }
    calls.push(request);
    const route =
      routes[`${request.method} ${url.pathname.slice(prefix.length)}`] ?? problem(404, "NOT_FOUND", "Not found");
    const body = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
    return new Response(body, {
      status: route.status ?? 200,
      headers: { "content-type": route.type ?? "application/json", "access-control-allow-origin": "*" },
    });
  };
  return { calls, fetch: fetcher as typeof fetch };
}
