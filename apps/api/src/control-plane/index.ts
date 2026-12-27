import { createAuditService } from "../audit/service";
import { createAuthService } from "../auth/service";
import { logGitEvents } from "../git/events";
import { createAuthzService } from "../authz/service";
import { createStatusReporting } from "../git/reporting";
import { createCatalogService } from "./catalog";
import { createDeletionService } from "./deletion";
import { createDeploymentService } from "./deployments";
import { createTerminalService } from "../terminal/service";
import { createBackupService } from "../backups/service";
import { createCertificateService } from "../certificates/service";
import { createNotificationService } from "../notifications/service";
import { createObservabilityService } from "../observability/service";
import { createSecretService } from "../secrets/service";
import { createGitService } from "./git";
import { createPreviewService } from "./previews";
import { createServerService } from "./servers";
import { createTriggerEngine } from "./triggers";
import { createBackgroundTasks, createLookups, type ControlPlaneDependencies } from "./types";

export { createDeploymentContextPort, type ContextLoader } from "./context";
export type { ControlPlaneDependencies, GitDependencies } from "./types";

/** Services behind API v1. Each throws AcornError with a stable code, mapped to a problem document. */
export function createControlPlane(dependencies: ControlPlaneDependencies) {
  const find = createLookups(dependencies.repositories);
  const tasks = createBackgroundTasks(dependencies.log);
  const deployments = createDeploymentService(dependencies, find);
  const audit = createAuditService(dependencies);
  const authz = createAuthzService(dependencies);
  const deletion = createDeletionService(dependencies, find, tasks);
  // The GitHub Deployments API follows the bus (NTA-19); its errors never reach a deployment.
  const reporter = dependencies.git?.reporter;
  const reporting =
    reporter && dependencies.bus
      ? createStatusReporting({
          bus: dependencies.bus,
          store: dependencies.store,
          repositories: dependencies.repositories,
          reporter,
          log: dependencies.log,
          edgeHttpsPort: dependencies.edgeHttpsPort,
        })
      : undefined;
  // NTA-94: webhooks, triggers and previews in the API log.
  const stopLogging = dependencies.bus ? logGitEvents(dependencies.bus, dependencies.log) : undefined;
  const previews = createPreviewService(dependencies, find, { deletion, reporting });
  const engine = createTriggerEngine(dependencies, find, { deployments, previews, reporting });
  const notifications = createNotificationService(dependencies);
  return {
    catalog: createCatalogService(dependencies, find),
    deployments,
    deletion,
    servers: createServerService(dependencies),
    git: createGitService(dependencies, find, { engine, previews, authorizer: authz.authorizer }),
    previews,
    // M4: users, invitations, API tokens and sign-in (lot U), the authorization and the audit log (lot V).
    auth: createAuthService({ ...dependencies, audit }),
    audit,
    authz,
    // M4-E: the browser terminal (lot X), checked and audited like the routes.
    terminal: createTerminalService(
      { ...dependencies, terminal: { authorizer: authz.authorizer, audit, ...dependencies.terminal } },
      find
    ),
    // M5 (spec M5 3.2): one service per lot, answering 501 until the lot implements it.
    secrets: createSecretService(dependencies, { authorizer: authz.authorizer }),
    observability: createObservabilityService(dependencies),
    notifications,
    backups: createBackupService(dependencies, {
      find,
      engine: dependencies.backups?.engine,
      authorizer: authz.authorizer,
    }),
    certificates: createCertificateService(dependencies),
    /** Resolves once the background deletions and the GitHub reports are done (tests, shutdown). */
    async idle() {
      await tasks.idle();
      await reporting?.idle();
      await tasks.idle();
      await audit.idle();
      await notifications.idle();
    },
    /** Stops following the bus (shutdown). */
    close() {
      reporting?.stop();
      stopLogging?.();
      notifications.stop();
    },
  };
}

export type ControlPlane = ReturnType<typeof createControlPlane>;
