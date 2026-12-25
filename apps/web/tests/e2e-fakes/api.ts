// The API app (apps/api createApp) over fake services, for the browser tests of the server views:
// no PostgreSQL, Redis or Docker, and server routes that answer before lot M implements them. The
// API package only exports its types, hence the relative imports of its sources.
import { AcornError } from "@neotamia/ntacorn-contracts";
import { createApp } from "../../../api/src/app";
import { createStaticTokenAuthenticator } from "../../../api/src/auth/static-token";
import type { ControlPlane } from "../../../api/src/control-plane";
import { environments, project, resources, servers } from "../fixtures/api";
import { E2E_TOKEN } from "./token";

const port = Number(process.env.E2E_API_PORT ?? 18550);
const webOrigin = process.env.E2E_WEB_ORIGIN ?? "http://127.0.0.1:18551";

function found<T>(item: T | undefined, code: "PROJECT_NOT_FOUND" | "ENVIRONMENT_NOT_FOUND" | "SERVER_NOT_FOUND") {
  if (item === undefined) throw new AcornError(code, "Not found");
  return item;
}

// Only the reads of the server, project and resource views.
const controlPlane = {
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
  },
  servers: {
    list: async () => ({ items: servers }),
    get: async (serverId: string) =>
      found(
        servers.find(item => item.id === serverId),
        "SERVER_NOT_FOUND"
      ),
  },
} as unknown as ControlPlane;

const app = createApp({
  corsOrigins: [webOrigin],
  isDatabaseReady: async () => true,
  authenticator: createStaticTokenAuthenticator(E2E_TOKEN),
  controlPlane,
});

const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: request => app.handle(request) });
console.info(`e2e fake API on ${server.url.origin}`);
