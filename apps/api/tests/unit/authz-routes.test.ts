import { describe, expect, test } from "bun:test";
import { AcornError, type Environment, type Principal, type Resource } from "@neotamia/ntacorn-contracts";
import {
  TEST_ADMIN_PRINCIPAL,
  TEST_PRINCIPALS,
  TEST_PROJECT_ID,
  createFakeAuditLog,
  projectMember,
} from "@neotamia/ntacorn-test-utils";
import { Elysia } from "elysia";
import { createApp } from "@/app";
import { createAuditService } from "@/audit/service";
import { createAuthzGuard } from "@/authz/guard";
import { ROUTE_RULES, ruleFor, unguardedRoutes } from "@/authz/routes";
import { createAuthzService } from "@/authz/service";
import type { ControlPlane } from "@/control-plane";

// The guard of every API v1 route (spec M4 4.3, criterion 8): the test enumerates the routes of the
// real app, so a route added without a rule in authz/routes.ts fails here, and checks on each one
// that an anonymous caller gets 401 and a caller without rights 403, before any handler runs.

const PRODUCTION_ID = "01a2b215-0000-7000-8000-00000000f001";
const PREVIEW_ID = "01a2b215-0000-7000-8000-00000000f002";
const environment = (id: string, kind: Environment["kind"]) =>
  ({ id, projectId: TEST_PROJECT_ID, kind }) as Environment;
const resource = (id: string, environmentId: string) => ({ id, environmentId }) as Resource;
const RESOURCES: Record<string, Resource> = {
  "01a2b215-0000-7000-8000-00000000f101": resource("01a2b215-0000-7000-8000-00000000f101", PRODUCTION_ID),
  "01a2b215-0000-7000-8000-00000000f102": resource("01a2b215-0000-7000-8000-00000000f102", PREVIEW_ID),
};
const [PRODUCTION_RESOURCE, PREVIEW_RESOURCE] = Object.keys(RESOURCES) as [string, string];

/** A service holding no scope: no capability on anything. */
const NOBODY: Principal = { subject: "nobody", kind: "service", scopes: [] };
const PRINCIPALS: Record<string, Principal> = {
  admin: TEST_ADMIN_PRINCIPAL,
  nobody: NOBODY,
  viewer: TEST_PRINCIPALS.viewer,
  previewDeployer: projectMember("deployer", { conditions: { environmentKinds: ["preview"] } }),
  projectAdmin: projectMember("project_admin"),
};

const auditLog = createFakeAuditLog();
const audit = createAuditService({ repositories: { auditEvents: auditLog }, log: () => undefined } as never);
const deployed: string[] = [];

// Services fail loudly: the requests of these tests must stop at the guard, except the deployment
// the preview deployer may start.
const controlPlane = new Proxy(
  {
    audit,
    authz: createAuthzService({
      repositories: {
        environments: {
          findById: async (id: string) =>
            id === PRODUCTION_ID ? environment(id, "permanent") : id === PREVIEW_ID ? environment(id, "preview") : null,
        },
        resources: { findById: async (id: string) => RESOURCES[id] ?? null },
      },
      store: {},
    } as never),
    deployments: {
      async create(resourceId: string) {
        deployed.push(resourceId);
        throw new AcornError("RUNTIME_UNAVAILABLE", "No deployment queue in this test");
      },
    },
  },
  {
    get(target, key) {
      if (key in target) return target[key as keyof typeof target];
      return new Proxy(
        {},
        {
          get: (_service, method) => () => {
            throw new Error(`The guard let a request reach ${String(key)}.${String(method)}`);
          },
        }
      );
    },
  }
) as unknown as ControlPlane;

const app = createApp({
  corsOrigins: [],
  isDatabaseReady: async () => true,
  authenticator: {
    async authenticate(request) {
      const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
      return (token && PRINCIPALS[token]) || null;
    },
  },
  controlPlane,
});

const V1_ROUTES = app.routes.filter(route => route.path.startsWith("/api/v1/"));
const SAMPLE_ID = "01a2b215-0000-7000-8000-00000000ffff";

/** A concrete URL for a route pattern. */
function urlOf(path: string): string {
  const concrete = path
    .replaceAll(/:(pr|installationId)\b/g, "1")
    .replaceAll(/:[A-Za-z]+/g, SAMPLE_ID)
    .replace(/\*$/, "get-session");
  return `http://localhost${concrete}`;
}

async function call(method: string, path: string, token?: string): Promise<{ status: number; code?: string }> {
  const response = await app.handle(
    new Request(urlOf(path), {
      method: method === "*" ? "GET" : method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })
  );
  const body = (await response.json().catch(() => ({}))) as { code?: string };
  return { status: response.status, ...(body.code ? { code: body.code } : {}) };
}

/** POST /projects with an invalid body. */
const postProject = (token?: string) =>
  app.handle(
    new Request("http://localhost/api/v1/projects", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ slug: "Not A Slug" }),
    })
  );

/** A deployment as the deployer limited to previews. */
const deploy = (resourceId: string) =>
  app.handle(
    new Request(`http://localhost/api/v1/resources/${resourceId}/deployments`, {
      method: "POST",
      headers: { authorization: "Bearer previewDeployer", "content-type": "application/json" },
      body: "{}",
    })
  );

describe("every API v1 route is guarded", () => {
  test("the app lists the v1 routes", () => {
    expect(V1_ROUTES.length).toBeGreaterThan(80);
  });

  test("each route has a rule, and each rule a route", () => {
    expect(unguardedRoutes(app.routes)).toEqual([]);
    const listed = new Set(V1_ROUTES.map(route => `${route.method} ${route.path}`));
    expect(Object.keys(ROUTE_RULES).filter(key => !listed.has(key))).toEqual([]);
  });

  test("a route without a rule is listed, and refused with 403", async () => {
    const probe = createAuthzGuard({
      authenticator: { authenticate: async () => TEST_ADMIN_PRINCIPAL },
      authz: createAuthzService({ repositories: {}, store: {} } as never),
      audit: createFakeAuditLog(),
    });
    const extra = new Elysia({ prefix: "/api/v1" })
      .onError(({ error }) => Response.json({ code: (error as { code?: string }).code }, { status: 403 }))
      .onTransform(probe.check)
      .get("/projects", () => ({ items: [] }))
      .get("/forgotten", () => "open");
    expect(unguardedRoutes(extra.routes)).toEqual(["GET /api/v1/forgotten"]);
    const response = await extra.handle(new Request("http://localhost/api/v1/forgotten"));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "FORBIDDEN" });
  });

  test("exceptions are explicit and justified", () => {
    const exceptions = Object.entries(ROUTE_RULES)
      .filter(([, rule]) => rule.kind !== "capability")
      .map(([key, rule]) => [key, rule.kind]);
    expect(exceptions.toSorted()).toEqual(
      [
        ["* /api/v1/auth/*", "public"],
        ["GET /api/v1/auth-config", "public"],
        ["GET /api/v1/git/github/app/callback", "public"],
        ["POST /api/v1/agents/join", "public"],
        // NTA-112: the instance CA certificate, which agents check before joining.
        ["GET /api/v1/agents/ca", "public"],
        ["POST /api/v1/bootstrap", "public"],
        ["POST /api/v1/invitations/inspect", "public"],
        ["POST /api/v1/tokens/device", "public"],
        ["POST /api/v1/tokens/device/token", "public"],
        ["POST /api/v1/webhooks/github", "public"],
        // M4-E (lot X): the session token of its first frame authenticates the terminal's socket.
        ["WS /api/v1/terminal", "public"],
        ["GET /api/v1/users/me", "signed-in"],
        ["POST /api/v1/config/validate", "signed-in"],
        ["POST /api/v1/invitations/accept", "signed-in"],
      ].toSorted()
    );
    for (const rule of Object.values(ROUTE_RULES))
      if (rule.kind !== "capability") expect(rule.reason.length).toBeGreaterThan(20);
  });

  test("an anonymous caller gets 401 UNAUTHENTICATED on every route but the public ones", async () => {
    const answers: string[] = [];
    for (const route of V1_ROUTES) {
      const rule = ruleFor(route.method, route.path);
      // oxlint-disable-next-line no-await-in-loop -- one route after the other keeps the report ordered
      const { status, code } = await call(route.method, route.path);
      const guarded = status === 401 && code === "UNAUTHENTICATED";
      if (guarded === (rule?.kind === "public")) answers.push(`${route.method} ${route.path}: ${status} ${code}`);
    }
    expect(answers).toEqual([]);
  });

  test("a caller without rights gets 403 FORBIDDEN on every capability route, and each is audited", async () => {
    auditLog.clear();
    const answers: string[] = [];
    const capabilityRoutes = V1_ROUTES.filter(route => ruleFor(route.method, route.path)?.kind === "capability");
    for (const route of capabilityRoutes) {
      // oxlint-disable-next-line no-await-in-loop -- one route after the other keeps the report ordered
      const { status, code } = await call(route.method, route.path, "nobody");
      if (status !== 403 || code !== "FORBIDDEN") answers.push(`${route.method} ${route.path}: ${status} ${code}`);
    }
    expect(answers).toEqual([]);
    await audit.idle();
    const denied = auditLog.ofAction("authz.denied");
    expect(denied).toHaveLength(capabilityRoutes.length);
    expect(denied.every(event => event.outcome === "denied" && event.actor.subject === "nobody")).toBe(true);
  });

  test("the guard answers before the request is validated", async () => {
    expect((await postProject()).status).toBe(401);
    expect((await postProject("viewer")).status).toBe(403);
    expect((await postProject("admin")).status).toBe(422);
  });
});

describe("installations a project may link repositories from (lot J7, M13, NTA-120)", () => {
  const list = "GET /api/v1/projects/:projectId/git/installations";
  const entry = "/api/v1/projects/:projectId/git/installations/:installationId";

  test("owners and admins keep the list, the project's members read it", () => {
    expect(ROUTE_RULES[list]).toMatchObject({ kind: "capability", action: "read", subject: "RepositoryLink" });
    expect(ROUTE_RULES[`PUT ${entry}`]).toMatchObject({
      kind: "capability",
      action: "manageGit",
      subject: "GitApp",
      audit: "git.installation_allowed",
    });
    expect(ROUTE_RULES[`DELETE ${entry}`]).toMatchObject({
      kind: "capability",
      action: "manageGit",
      subject: "GitApp",
      audit: "git.installation_denied",
    });
    // Linking itself stays a project admin's right: the allowlist is checked by the handler.
    expect(ROUTE_RULES["PUT /api/v1/resources/:resourceId/repository"]).toMatchObject({
      action: "manageGit",
      subject: "RepositoryLink",
    });
  });

  test("a project admin is refused before any handler runs", async () => {
    expect(await call("PUT", entry, "projectAdmin")).toEqual({ status: 403, code: "FORBIDDEN" });
    expect(await call("DELETE", entry, "projectAdmin")).toEqual({ status: 403, code: "FORBIDDEN" });
  });
});

describe("ABAC through the guard", () => {
  test("a deployer limited to previews cannot deploy production", async () => {
    auditLog.clear();
    const refused = await deploy(PRODUCTION_RESOURCE);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "FORBIDDEN", detail: "Not allowed to deploy Resource" });
    await audit.idle();
    expect(auditLog.ofAction("authz.denied")).toEqual([
      expect.objectContaining({
        target: { type: "Resource", id: PRODUCTION_RESOURCE },
        data: { route: "POST /api/v1/resources/:resourceId/deployments", capability: "deploy" },
      }),
    ]);
    expect(deployed).toEqual([]);
  });

  test("and reaches the deployment of a preview, whose outcome the audit records", async () => {
    auditLog.clear();
    const failed = await deploy(PREVIEW_RESOURCE);
    expect(failed.status).toBe(503);
    expect(deployed).toEqual([PREVIEW_RESOURCE]);
    await audit.idle();
    expect(auditLog.ofAction("deployment.created")).toEqual([
      expect.objectContaining({
        outcome: "failure",
        target: { type: "Resource", id: PREVIEW_RESOURCE },
        data: { route: "POST /api/v1/resources/:resourceId/deployments", status: 503 },
      }),
    ]);
  });
});
