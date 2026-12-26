import type { DeploymentStatus } from "@neotamia/ntacorn-contracts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Io } from "@/context";

// An in-memory stand-in for API v1 (lot F builds the real one in parallel). It answers with the
// shapes of the contracts' API bodies and the problem documents of the API skeleton.

export const TOKEN = "t".repeat(40);
const NOW = "2026-12-25T10:00:00.000Z";

type Json = Record<string, unknown>;

let counter = 0;
const uuid = () => `0194f5a0-0000-7000-8000-${String(++counter).padStart(12, "0")}`;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const problem = (status: number, code: string, title: string, detail?: string) =>
  new Response(JSON.stringify({ type: code.toLowerCase(), code, title, status, ...(detail ? { detail } : {}) }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });

const environment = (projectId: string, slug: string) => ({
  id: uuid(),
  projectId,
  slug,
  name: slug,
  kind: "permanent",
  status: "active",
  defaults: {},
  createdAt: NOW,
  updatedAt: NOW,
});
const view = ({ steps: _steps, ...rest }: Json) => rest;

export interface FakeApi {
  fetcher: typeof fetch;
  requests: { method: string; path: string; body?: unknown }[];
  projects: Json[];
  environments: Json[];
  resources: Json[];
  domains: Json[];
  deployments: Json[];
  variables: Map<string, Json[]>;
  /** Statuses a deployment goes through, one per GET /deployments/:id. */
  progression: DeploymentStatus[];
  /** Body of GET /deployments/:id/logs, sent as text/event-stream. */
  logStream: string;
  addProject(slug: string): Json;
}

export function createFakeApi(): FakeApi {
  const api: FakeApi = {
    fetcher: undefined as unknown as typeof fetch,
    requests: [],
    projects: [],
    environments: [],
    resources: [],
    domains: [],
    deployments: [],
    variables: new Map(),
    progression: ["preparing", "starting", "verifying", "active"],
    logStream: "",
    addProject(slug) {
      const project = {
        id: uuid(),
        slug,
        name: slug,
        status: "active",
        defaults: {},
        createdAt: NOW,
        updatedAt: NOW,
      };
      api.projects.push(project);
      api.environments.push(environment(String(project.id), "production"));
      return project;
    },
  };

  const deployment = (resourceId: string, trigger: string, rollbackOf?: string) => {
    const revision = api.deployments.filter(item => item.resourceId === resourceId).length + 1;
    const record = {
      id: uuid(),
      resourceId,
      revision,
      status: "queued",
      trigger,
      triggeredBy: "admin",
      sourceRef: { kind: "image", image: "traefik/whoami" },
      ...(rollbackOf ? { rollbackOf } : {}),
      queuedAt: NOW,
      steps: 0,
    };
    api.deployments.push(record);
    return record;
  };

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined);
    api.requests.push({ method: request.method, path: url.pathname + url.search, body });
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`)
      return problem(401, "UNAUTHENTICATED", "Authentication required", "Send Authorization: Bearer <token>");
    const route = `${request.method} ${url.pathname.replace(/^\/api\/v1/, "")}`;
    const match = (pattern: string) => {
      const regex = new RegExp(`^${pattern.replaceAll(":id", "([0-9a-f-]+)")}$`);
      return regex.exec(route)?.slice(1);
    };
    const input = (body ?? {}) as Json;
    let params: string[] | undefined;

    if (match("GET /instance/settings")) return problem(501, "NOT_IMPLEMENTED", "Not implemented yet");
    if (match("GET /projects")) return json(200, { items: api.projects });
    if (match("POST /projects")) {
      if (api.projects.some(item => item.slug === input.slug)) return problem(409, "SLUG_TAKEN", "Slug taken");
      const project = api.addProject(String(input.slug));
      Object.assign(project, input);
      return json(201, project);
    }
    if ((params = match("GET /projects/:id/environments")))
      return json(200, { items: api.environments.filter(item => item.projectId === params?.[0]) });
    if ((params = match("POST /projects/:id/environments"))) {
      const created = { ...environment(String(params[0]), String(input.slug)), name: input.name };
      api.environments.push(created);
      return json(201, created);
    }
    if ((params = match("GET /environments/:id/resources")))
      return json(200, { items: api.resources.filter(item => item.environmentId === params?.[0]) });
    if ((params = match("POST /environments/:id/resources"))) {
      const resource = {
        id: uuid(),
        environmentId: params[0],
        ...input,
        type: (input.spec as Json).type,
        status: "idle",
        specVersion: 1,
        lastRevision: 0,
        createdAt: NOW,
        updatedAt: NOW,
      };
      api.resources.push(resource);
      return json(201, resource);
    }
    if ((params = match("GET /resources/:id"))) {
      const resource = api.resources.find(item => item.id === params?.[0]);
      return resource ? json(200, resource) : problem(404, "RESOURCE_NOT_FOUND", "Resource not found");
    }
    if ((params = match("GET /\\w+/:id/variables")))
      return json(200, { items: api.variables.get(String(params[0])) ?? [] });
    if ((params = match("PUT /\\w+/:id/variables"))) {
      const items = ((input.variables ?? []) as Json[]).map(variable => {
        const secret = variable.isSecret === true;
        return secret
          ? { key: variable.key, isSecret: true, updatedAt: NOW }
          : { key: variable.key, value: variable.value, isSecret: false, updatedAt: NOW };
      });
      api.variables.set(String(params[0]), items);
      return json(200, { items });
    }
    if ((params = match("GET /resources/:id/domains")))
      return json(200, { items: api.domains.filter(item => item.resourceId === params?.[0]) });
    if ((params = match("POST /resources/:id/domains"))) {
      const domain = {
        id: uuid(),
        resourceId: params[0],
        origin: "custom",
        primary: false,
        redirectPermanent: true,
        certificate: { status: "pending" },
        ...input,
        createdAt: NOW,
        updatedAt: NOW,
      };
      api.domains.push(domain);
      return json(201, domain);
    }
    if ((params = match("POST /resources/:id/(restart|stop)"))) {
      const resource = api.resources.find(item => item.id === params?.[0]);
      if (!resource) return problem(404, "RESOURCE_NOT_FOUND", "Resource not found");
      return json(202, { status: "accepted" });
    }
    if ((params = match("POST /resources/:id/deployments")))
      return json(202, view(deployment(String(params[0]), String(input.trigger ?? "api"))));
    if ((params = match("GET /resources/:id/deployments")))
      return json(200, { items: api.deployments.filter(item => item.resourceId === params?.[0]).map(view) });
    if ((params = match("POST /deployments/:id/rollback"))) {
      const target = api.deployments.find(item => item.id === params?.[0]);
      if (!target) return problem(404, "DEPLOYMENT_NOT_FOUND", "Deployment not found");
      return json(202, view(deployment(String(target.resourceId), "rollback", String(target.id))));
    }
    if ((params = match("GET /deployments/:id/logs")))
      return new Response(api.logStream, { headers: { "content-type": "text/event-stream" } });
    if ((params = match("GET /deployments/:id"))) {
      const record = api.deployments.find(item => item.id === params?.[0]);
      if (!record) return problem(404, "DEPLOYMENT_NOT_FOUND", "Deployment not found");
      const step = Math.min(Number(record.steps), api.progression.length - 1);
      record.status = api.progression[step];
      record.steps = Number(record.steps) + 1;
      if (record.status === "failed")
        record.error = { code: "HEALTHCHECK_FAILED", message: "Health check failed", step: "verify" };
      return json(200, view(record));
    }
    return problem(404, "NOT_FOUND", "Route not found");
  }

  api.fetcher = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handle(new Request(input, init))) as typeof fetch;
  return api;
}

export interface TestIo extends Io {
  out: string[];
  err: string[];
  stdout(text: string): void;
}

/** A temporary HOME: tests never read or write the real ~/.acorn. */
export async function withHome<T>(body: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "acorn-cli-test-"));
  try {
    return await body(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export function makeIo(overrides: Partial<Io> & { home: string }): TestIo & { output(): string; errors(): string } {
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  return {
    out,
    err,
    env: {},
    stdout: text => void out.push(text),
    stderr: text => void err.push(text),
    readStdin: async () => "",
    stdinIsTty: true,
    sleep: async ms => void (clock += ms),
    now: () => clock,
    parsePaasYaml: () => {
      throw new Error("not implemented");
    },
    ...overrides,
    output: () => out.join(""),
    errors: () => err.join(""),
  };
}
