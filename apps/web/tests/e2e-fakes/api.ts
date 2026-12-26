// The API app (apps/api createApp) over fake services, for the browser tests of the server and Git
// views: no PostgreSQL, Redis or Docker, and server and Git routes that answer before lots M and Q
// implement them. The API package only exports its types, hence the relative imports of its sources.
import { AcornError } from "@neotamia/ntacorn-contracts";
import { createApp } from "../../../api/src/app";
import { createAuditService } from "../../../api/src/audit/service";
import { createStaticTokenAuthenticator } from "../../../api/src/auth/static-token";
import { createAuthzService } from "../../../api/src/authz/service";
import type { ControlPlane } from "../../../api/src/control-plane";
import {
  environments as permanentEnvironments,
  gitApp,
  installations,
  previewEnvironment,
  previewPolicy,
  previews,
  project,
  repositoryLink,
  resources,
  servers,
  triggers,
} from "../fixtures/api";
import { opsControlPlane, resetOps } from "./ops";
import { E2E_TOKEN } from "./token";

const port = Number(process.env.E2E_API_PORT ?? 18550);
const webOrigin = process.env.E2E_WEB_ORIGIN ?? "http://127.0.0.1:18551";

const environments = [...permanentEnvironments, previewEnvironment];

type NotFoundCode =
  "PROJECT_NOT_FOUND" | "ENVIRONMENT_NOT_FOUND" | "RESOURCE_NOT_FOUND" | "SERVER_NOT_FOUND" | "NOT_FOUND";

function found<T>(item: T | undefined, code: NotFoundCode, message = "Not found") {
  if (item === undefined) throw new AcornError(code, message);
  return item;
}

const resourceById = (resourceId: string) =>
  found(
    resources.find(item => item.id === resourceId),
    "RESOURCE_NOT_FOUND"
  );

// Only the reads of the server, project, resource and Git views, behind the guard (M4): the
// administrator token is decided without loading subjects, and audit events go nowhere. ops.ts
// (lot X) adds the operations, merged service by service below.
const reads = {
  authz: createAuthzService({ repositories: {}, store: {} } as never),
  audit: createAuditService({
    repositories: { auditEvents: { record: async () => undefined } },
    log: () => undefined,
  } as never),
  catalog: {
    listProjects: async () => ({ items: [project] }),
    project: async (projectId: string) => found(projectId === project.id ? project : undefined, "PROJECT_NOT_FOUND"),
    listEnvironments: async (projectId: string) => ({
      items: environments.filter(item => item.projectId === projectId),
    }),
    environment: async (environmentId: string) =>
      found(
        environments.find(item => item.id === environmentId),
        "ENVIRONMENT_NOT_FOUND"
      ),
    listResources: async (environmentId: string) => ({
      items: resources.filter(item => item.environmentId === environmentId),
    }),
    resource: async (resourceId: string) => resourceById(resourceId),
  },
  // The resource page opens on its deployments tab; these resources have none.
  deployments: {
    async list(resourceId: string) {
      resourceById(resourceId);
      return { items: [] };
    },
  },
  git: {
    app: async () => gitApp,
    installations: async () => ({ items: installations }),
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

const ops = opsControlPlane(`http://127.0.0.1:${port}`);
const controlPlane = Object.fromEntries(
  [...new Set([...Object.keys(reads), ...Object.keys(ops)])].map(key => [
    key,
    { ...reads[key as keyof typeof reads], ...ops[key as keyof typeof ops] },
  ])
) as unknown as ControlPlane;

const app = createApp({
  corsOrigins: [webOrigin],
  isDatabaseReady: async () => true,
  authenticator: createStaticTokenAuthenticator(E2E_TOKEN),
  controlPlane,
});

// Test only (lot X): reset the ops state, and a fake GitHub page that answers the manifest form
// with the redirect GitHub would send.
app
  .post("/__e2e/reset", () => {
    resetOps();
    return { status: "reset" };
  })
  .post("/__e2e/github/settings/apps/new", ({ body, query, redirect }) => {
    const manifest = JSON.parse(String((body as { manifest?: unknown }).manifest ?? "{}")) as { redirect_url?: string };
    const target = new URL(manifest.redirect_url ?? webOrigin);
    target.searchParams.set("code", "e2e-manifest-code");
    target.searchParams.set("state", String(query.state ?? ""));
    return redirect(target.toString(), 302);
  });

// listen() rather than Bun.serve: the terminal's WebSocket needs Elysia's handler.
app.listen({ hostname: "127.0.0.1", port }, () => console.info(`e2e fake API on http://127.0.0.1:${port}`));
