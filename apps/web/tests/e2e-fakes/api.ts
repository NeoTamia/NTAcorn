// The API app (apps/api createApp) over fake services, for the browser tests of the web: no
// PostgreSQL, Redis or Docker. Server and Git reads answer from fixtures (lots N and R); the core
// routes (projects to deployments) and the sign-in of lot U are stateful fakes (core.ts, lot W).
// The API package only exports its types, hence the relative imports of its sources.
import { AcornError } from "@neotamia/ntacorn-contracts";
import { createApp } from "../../../api/src/app";
import { createAuditService } from "../../../api/src/audit/service";
import { createStaticTokenAuthenticator } from "../../../api/src/auth/static-token";
import { createAuthzService } from "../../../api/src/authz/service";
import type { ControlPlane } from "../../../api/src/control-plane";
import {
  gitApp,
  installations,
  previewPolicy,
  previews,
  project,
  repositoryLink,
  resources,
  servers,
  triggers,
} from "../fixtures/api";
import {
  addDatabase,
  authzRepositories,
  authzStore,
  catalog,
  createFakeAuth,
  deployments,
  finishDeployment,
  inspectState,
  requireTwoFactor,
  resetState,
  sessionThen,
} from "./core";
import { opsControlPlane, resetOps } from "./ops";
import { E2E_TOKEN } from "./token";

const port = Number(process.env.E2E_API_PORT ?? 18550);
const webOrigin = process.env.E2E_WEB_ORIGIN ?? "http://127.0.0.1:18551";
const apiOrigin = `http://127.0.0.1:${port}`;

type NotFoundCode = "PROJECT_NOT_FOUND" | "RESOURCE_NOT_FOUND" | "SERVER_NOT_FOUND" | "NOT_FOUND";

function found<T>(item: T | undefined, code: NotFoundCode, message = "Not found") {
  if (item === undefined) throw new AcornError(code, message);
  return item;
}

const resourceById = (resourceId: string) =>
  found(
    resources.find(item => item.id === resourceId),
    "RESOURCE_NOT_FOUND"
  );

const auth = createFakeAuth({ webOrigin, apiOrigin });

const core = {
  // The guard of lot V decides on the fake state: the administrator token needs no subject, a
  // user's project roles are checked against the environment of what the route acts on.
  authz: createAuthzService({ repositories: authzRepositories, store: authzStore } as never),
  audit: createAuditService({
    repositories: { auditEvents: { record: async () => undefined } },
    log: () => undefined,
  } as never),
  catalog,
  deployments,
  auth,
  git: {
    app: async () => gitApp,
    installations: async () => ({ items: installations }),
    // Lot J7: no installation is allowed per project in these fakes.
    projectInstallations: async () => ({ items: [] }),
    async repositoryLink(resourceId: string) {
      resourceById(resourceId);
      return found(
        repositoryLink.resourceId === resourceId ? repositoryLink : undefined,
        "NOT_FOUND",
        "The resource has no linked repository"
      );
    },
    async triggers(resourceId: string) {
      resourceById(resourceId);
      return { items: triggers.filter(item => item.resourceId === resourceId) };
    },
    async previewPolicy(projectId: string) {
      found(projectId === project.id ? project : undefined, "PROJECT_NOT_FOUND");
      return previewPolicy;
    },
    previews: async (projectId: string) => ({ items: previews.filter(item => item.projectId === projectId) }),
  },
  servers: {
    list: async () => ({ items: servers }),
    get: async (serverId: string) =>
      found(
        servers.find(item => item.id === serverId),
        "SERVER_NOT_FOUND"
      ),
  },
};

// Lot X's operations (ops.ts) are merged service by service. The servers, Git and audit views of
// lot X act on its stateful fakes; elsewhere (catalog, deployments, auth) the core fakes win on a
// method both have, so the views of lot W keep their state. A cast keeps the fake free of the
// services the views do not call.
const ops = opsControlPlane(apiOrigin);
const OPS_FIRST = new Set(["servers", "git", "audit"]);
const controlPlane = Object.fromEntries(
  [...new Set([...Object.keys(core), ...Object.keys(ops)])].map(key => {
    const mine = ops[key as keyof typeof ops];
    const theirs = core[key as keyof typeof core];
    return [key, OPS_FIRST.has(key) ? { ...theirs, ...mine } : { ...mine, ...theirs }];
  })
) as unknown as ControlPlane;

const app = createApp({
  corsOrigins: [webOrigin],
  isDatabaseReady: async () => true,
  authenticator: sessionThen(createStaticTokenAuthenticator(E2E_TOKEN)),
  controlPlane,
});

// Test controls, outside the API: reset the state, finish a deployment, read what happened.
function control(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/__e2e/")) return undefined;
  if (url.pathname === "/__e2e/oauth") return auth.oauth(request);
  if (request.method === "POST" && url.pathname === "/__e2e/reset") {
    resetState();
    resetOps();
    return Response.json({ status: "reset" });
  }
  const finish = /^\/__e2e\/deployments\/([^/]+)\/finish$/.exec(url.pathname);
  if (request.method === "POST" && finish) {
    finishDeployment(finish[1]!);
    return Response.json({ status: "finished" });
  }
  if (request.method === "POST" && url.pathname === "/__e2e/database") {
    addDatabase();
    return Response.json({ status: "added" });
  }
  if (request.method === "POST" && url.pathname === "/__e2e/require-two-factor") {
    requireTwoFactor();
    return Response.json({ status: "required" });
  }
  if (url.pathname === "/__e2e/state") return Response.json(inspectState());
  return new Response("Not found", { status: 404 });
}

/**
 * Lot X: a fake GitHub page that answers the App manifest form with the redirect GitHub sends
 * after creating the App (code and the single-use state).
 */
async function fakeGitHub(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/__e2e/github/settings/apps/new") return undefined;
  const form = await request.formData();
  const manifest = JSON.parse(String(form.get("manifest") ?? "{}")) as { redirect_url?: string };
  const target = new URL(manifest.redirect_url ?? webOrigin);
  target.searchParams.set("code", "e2e-manifest-code");
  target.searchParams.set("state", url.searchParams.get("state") ?? "");
  return Response.redirect(target.toString(), 302);
}

// Elysia's listen rather than Bun.serve: the terminal's WebSocket (lot X) needs Elysia's handler.
// The test controls answer first, before any route.
app.onRequest(async ({ request }) => (await fakeGitHub(request)) ?? control(request));
app.listen({ hostname: "127.0.0.1", port, idleTimeout: 0 }, () => console.info(`e2e fake API on ${apiOrigin}`));
