import {
  AcceptedSchema,
  AgentCaSchema,
  CreateDeploymentSchema,
  CreateDeployTriggerSchema,
  CreateGitAppManifestSchema,
  CreateDomainSchema,
  CreateEnvironmentSchema,
  CreateProjectSchema,
  CreateResourceSchema,
  CreateServerResultSchema,
  CreateServerSchema,
  DeploymentDetailSchema,
  DeploymentEventListSchema,
  DeploymentListSchema,
  DeploymentLogsQuerySchema,
  DeploymentParamsSchema,
  DeploymentSchema,
  DeployTriggerListSchema,
  DeployTriggerSchema,
  DomainListSchema,
  DomainParamsSchema,
  DomainSchema,
  EffectiveConfigViewSchema,
  EnvironmentListSchema,
  EnvironmentParamsSchema,
  EnvironmentSchema,
  GitAppCallbackQuerySchema,
  GitAppManifestResultSchema,
  GitAppSchema,
  GitHubWebhookHeadersSchema,
  GitInstallationListSchema,
  GitInstallationParamsSchema,
  ProjectGitInstallationListSchema,
  ProjectGitInstallationSchema,
  ProjectInstallationParamsSchema,
  GitRepositoryListSchema,
  IfMatchHeadersSchema,
  InstanceSettingsViewSchema,
  JoinRequestSchema,
  JoinResponseSchema,
  ProjectListSchema,
  ProjectParamsSchema,
  ProjectSchema,
  PreviewListSchema,
  PreviewParamsSchema,
  ApprovePreviewSchema,
  PreviewPolicySchema,
  PreviewSchema,
  PutPreviewPolicySchema,
  PutRepositoryLinkSchema,
  PutVariablesSchema,
  RepositoryLinkSchema,
  ResourceListSchema,
  ResourceParamsSchema,
  ResourceSchema,
  RotateJoinTokenResultSchema,
  ServerListSchema,
  ServerParamsSchema,
  ServerSchema,
  TriggerParamsSchema,
  UpdateDeployTriggerSchema,
  UpdateDomainSchema,
  UpdateEnvironmentSchema,
  UpdateInstanceSettingsSchema,
  UpdateProjectSchema,
  UpdateResourceSchema,
  UpdateServerSchema,
  ValidateConfigResultSchema,
  ValidateConfigSchema,
  VariableListSchema,
  VariablesQuerySchema,
  AcornError,
  type Authenticator,
  type Principal,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { auditRoutes } from "../audit/routes";
import { backupRoutes } from "../backups/routes";
import { certificateRoutes } from "../certificates/routes";
import { notificationRoutes } from "../notifications/routes";
import { observabilityRoutes } from "../observability/routes";
import { secretRoutes } from "../secrets/routes";
import { principalPlugin } from "../auth/principal";
import { authenticateOnce, createAuthzGuard } from "../authz/guard";
import { authRoutes } from "../auth/routes";
import type { ControlPlane } from "../control-plane";
import type { ProblemOf } from "../problem";
import { terminalSessionRoutes, terminalSocketRoutes } from "../terminal/routes";
import { responses } from "./responses";
import { tokenRoutes } from "./tokens";
import { userRoutes } from "./users";

// API v1 (lot F): every route declares its params, body and response schemas, which drive validation,
// the OpenAPI document and the Eden types. Handlers delegate to the control plane services; their
// AcornError is turned into a problem document by the app's error handler. The guard (lot V,
// authz/guard.ts) checks every route against its rule in authz/routes.ts.

/** The guard below answers 401 first; this only narrows the type. */
function subject(principal: Principal | null): Principal {
  if (!principal) throw new AcornError("UNAUTHENTICATED", "Authentication required");
  return principal;
}

export function v1Routes({
  authenticator: requestAuthenticator,
  controlPlane,
}: {
  authenticator: Authenticator;
  /** Kept for the callers; problems now come from the AcornError the guard throws. */
  problemOf?: ProblemOf;
  controlPlane: ControlPlane;
}) {
  const { catalog, deployments, deletion, servers, git, auth, audit, authz } = controlPlane;
  // One authentication per request for the guard and every route module.
  const authenticator = authenticateOnce(requestAuthenticator);
  const guard = createAuthzGuard({ authenticator, authz, audit });

  return (
    new Elysia({ name: "api-v1", prefix: "/api/v1" })
      // Audit (lot V): every v1 route, public ones included, records its audit action once answered.
      .onAfterResponse(guard.record)
      // Agent join (spec M2 4.3): registered before the admin guard, since the agent holds no admin
      // token. The one-time join token in the body authenticates it (I22).
      .post("/agents/join", { body: JoinRequestSchema, response: responses({ 200: JoinResponseSchema }) }, ({ body }) =>
        servers.join(body)
      )
      // NTA-112: the instance CA certificate is public; an agent checks its fingerprint first.
      .get("/agents/ca", { response: responses({ 200: AgentCaSchema }) }, () => servers.caCertificate())
      // GitHub webhooks (spec M3 4): authenticated by the HMAC of the raw body (I31), so the body is
      // kept as bytes. 202 at once; the events are processed from a Redis queue.
      .post(
        "/webhooks/github",
        {
          parse: "arrayBuffer",
          headers: GitHubWebhookHeadersSchema,
          response: responses({ 202: AcceptedSchema }),
        },
        async ({ body, request, status }) =>
          status(
            202,
            await git.receiveWebhook({
              headers: request.headers,
              body: new Uint8Array(body instanceof ArrayBuffer ? body : new ArrayBuffer(0)),
            })
          )
      )
      // GitHub redirects the administrator's browser here after the manifest flow, without the admin
      // token: the single-use `state` of POST /git/github/app/manifest authenticates the call.
      .get(
        "/git/github/app/callback",
        { query: GitAppCallbackQuerySchema, response: responses({ 200: GitAppSchema }) },
        ({ query }) => git.completeAppManifest(query)
      )

      // M4 (lot U): Better Auth under /auth/*, the login and bootstrap pages, the invitation preview
      // and the CLI side of the device flow, each authenticated by its own token.
      .use(authRoutes({ auth }))
      // M4-E (lot X): the terminal's WebSocket, authenticated by the session token of its first frame.
      .use(terminalSocketRoutes({ terminal: controlPlane.terminal }))

      // The guard (lot V): 401 without a principal, 403 without the route's capability, before the
      // request is validated; list routes keep the items the caller may read.
      .use(principalPlugin(authenticator))
      .onTransform(guard.check)
      .onAfterHandle(guard.filter)

      // M4: users and invitations, personal API tokens (lot U), the audit log (lot V).
      .use(userRoutes({ authenticator, auth }))
      .use(tokenRoutes({ authenticator, auth }))
      .use(auditRoutes({ authenticator, audit }))
      // M4-E (lot X): the terminal session, behind the `terminal` capability.
      .use(terminalSessionRoutes({ authenticator, terminal: controlPlane.terminal }))
      // M5 (spec M5 3.2): one module per lot, each owning its routes file.
      .use(secretRoutes({ authenticator, secrets: controlPlane.secrets }))
      .use(observabilityRoutes({ authenticator, observability: controlPlane.observability }))
      .use(notificationRoutes({ authenticator, notifications: controlPlane.notifications }))
      .use(backupRoutes({ authenticator, backups: controlPlane.backups }))
      .use(certificateRoutes({ authenticator, certificates: controlPlane.certificates }))

      // Instance
      .get("/instance/settings", { response: responses({ 200: InstanceSettingsViewSchema }) }, async () =>
        catalog.instance()
      )
      .patch(
        "/instance/settings",
        {
          body: UpdateInstanceSettingsSchema,
          response: responses({ 200: InstanceSettingsViewSchema }),
        },
        ({ body }) => catalog.updateInstance(body)
      )

      // Servers (M2). The join token and command are returned once, at creation or rotation.
      .get("/servers", { response: responses({ 200: ServerListSchema }) }, () => servers.list())
      .post(
        "/servers",
        { body: CreateServerSchema, response: responses({ 201: CreateServerResultSchema }) },
        async ({ body, status }) => status(201, await servers.create(body))
      )
      .get(
        "/servers/:serverId",
        { params: ServerParamsSchema, response: responses({ 200: ServerSchema }) },
        ({ params }) => servers.get(params.serverId)
      )
      .get(
        "/servers/:serverId/environments",
        { params: ServerParamsSchema, response: responses({ 200: EnvironmentListSchema }) },
        ({ params }) => servers.environments(params.serverId)
      )
      .patch(
        "/servers/:serverId",
        { params: ServerParamsSchema, body: UpdateServerSchema, response: responses({ 200: ServerSchema }) },
        ({ params, body }) => servers.update(params.serverId, body)
      )
      .delete(
        "/servers/:serverId",
        { params: ServerParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await servers.remove(params.serverId))
      )
      .post(
        "/servers/:serverId/join-token",
        { params: ServerParamsSchema, response: responses({ 201: RotateJoinTokenResultSchema }) },
        async ({ params, status }) => status(201, await servers.rotateJoinToken(params.serverId))
      )

      // Git integration (M3): the GitHub App, its installations, repository links, triggers, previews.
      .post(
        "/git/github/app/manifest",
        { body: CreateGitAppManifestSchema, response: responses({ 201: GitAppManifestResultSchema }) },
        async ({ body, status }) => status(201, await git.createAppManifest(body))
      )
      .get("/git/github/app", { response: responses({ 200: GitAppSchema }) }, () => git.app())
      .delete("/git/github/app", { response: responses({ 202: AcceptedSchema }) }, async ({ status }) =>
        status(202, await git.removeApp())
      )
      .get("/git/installations", { response: responses({ 200: GitInstallationListSchema }) }, () => git.installations())
      .get(
        "/git/installations/:installationId/repositories",
        { params: GitInstallationParamsSchema, response: responses({ 200: GitRepositoryListSchema }) },
        ({ params }) => git.installationRepositories(Number(params.installationId))
      )
      // Lot J7 (M13): the installations whose repositories the project's admins may link.
      .get(
        "/projects/:projectId/git/installations",
        { params: ProjectParamsSchema, response: responses({ 200: ProjectGitInstallationListSchema }) },
        ({ params }) => git.projectInstallations(params.projectId)
      )
      .put(
        "/projects/:projectId/git/installations/:installationId",
        { params: ProjectInstallationParamsSchema, response: responses({ 200: ProjectGitInstallationSchema }) },
        ({ params }) => git.allowInstallation(params.projectId, Number(params.installationId))
      )
      .delete(
        "/projects/:projectId/git/installations/:installationId",
        { params: ProjectInstallationParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) =>
          status(202, await git.denyInstallation(params.projectId, Number(params.installationId)))
      )
      .get(
        "/resources/:resourceId/repository",
        { params: ResourceParamsSchema, response: responses({ 200: RepositoryLinkSchema }) },
        ({ params }) => git.repositoryLink(params.resourceId)
      )
      .put(
        "/resources/:resourceId/repository",
        {
          params: ResourceParamsSchema,
          body: PutRepositoryLinkSchema,
          response: responses({ 200: RepositoryLinkSchema }),
        },
        ({ params, body, principal }) => git.linkRepository(params.resourceId, body, subject(principal))
      )
      .delete(
        "/resources/:resourceId/repository",
        { params: ResourceParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await git.unlinkRepository(params.resourceId))
      )
      .get(
        "/resources/:resourceId/triggers",
        { params: ResourceParamsSchema, response: responses({ 200: DeployTriggerListSchema }) },
        ({ params }) => git.triggers(params.resourceId)
      )
      .post(
        "/resources/:resourceId/triggers",
        {
          params: ResourceParamsSchema,
          body: CreateDeployTriggerSchema,
          response: responses({ 201: DeployTriggerSchema }),
        },
        async ({ params, body, status }) => status(201, await git.createTrigger(params.resourceId, body))
      )
      .patch(
        "/triggers/:triggerId",
        {
          params: TriggerParamsSchema,
          body: UpdateDeployTriggerSchema,
          response: responses({ 200: DeployTriggerSchema }),
        },
        ({ params, body }) => git.updateTrigger(params.triggerId, body)
      )
      .delete(
        "/triggers/:triggerId",
        { params: TriggerParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await git.removeTrigger(params.triggerId))
      )
      .get(
        "/projects/:projectId/preview-policy",
        { params: ProjectParamsSchema, response: responses({ 200: PreviewPolicySchema }) },
        ({ params }) => git.previewPolicy(params.projectId)
      )
      .put(
        "/projects/:projectId/preview-policy",
        {
          params: ProjectParamsSchema,
          body: PutPreviewPolicySchema,
          response: responses({ 200: PreviewPolicySchema }),
        },
        ({ params, body }) => git.putPreviewPolicy(params.projectId, body)
      )
      .get(
        "/projects/:projectId/previews",
        { params: ProjectParamsSchema, response: responses({ 200: PreviewListSchema }) },
        ({ params }) => git.previews(params.projectId)
      )
      .post(
        "/projects/:projectId/previews/:pr/approve",
        { params: PreviewParamsSchema, body: ApprovePreviewSchema, response: responses({ 202: PreviewSchema }) },
        async ({ params, body, status }) =>
          status(202, await git.approvePreview(params.projectId, Number(params.pr), body.headSha))
      )
      .delete(
        "/projects/:projectId/previews/:pr",
        { params: PreviewParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await git.destroyPreview(params.projectId, Number(params.pr)))
      )

      // Projects (creating one also creates its production environment)
      .get("/projects", { response: responses({ 200: ProjectListSchema }) }, () => catalog.listProjects())
      .post(
        "/projects",
        { body: CreateProjectSchema, response: responses({ 201: ProjectSchema }) },
        async ({ body, status }) => status(201, await catalog.createProject(body))
      )
      .get(
        "/projects/:projectId",
        { params: ProjectParamsSchema, response: responses({ 200: ProjectSchema }) },
        ({ params }) => catalog.project(params.projectId)
      )
      .patch(
        "/projects/:projectId",
        {
          params: ProjectParamsSchema,
          body: UpdateProjectSchema,
          response: responses({ 200: ProjectSchema }),
        },
        ({ params, body }) => catalog.updateProject(params.projectId, body)
      )
      .delete(
        "/projects/:projectId",
        { params: ProjectParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await deletion.deleteProject(params.projectId))
      )

      // Environments. Moving one to another server (`serverId`) checks I20 and I21.
      .get(
        "/projects/:projectId/environments",
        {
          params: ProjectParamsSchema,
          response: responses({ 200: EnvironmentListSchema }),
        },
        ({ params }) => catalog.listEnvironments(params.projectId)
      )
      .post(
        "/projects/:projectId/environments",
        {
          params: ProjectParamsSchema,
          body: CreateEnvironmentSchema,
          response: responses({ 201: EnvironmentSchema }),
        },
        async ({ params, body, status }) => status(201, await catalog.createEnvironment(params.projectId, body))
      )
      .get(
        "/environments/:environmentId",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 200: EnvironmentSchema }),
        },
        ({ params }) => catalog.environment(params.environmentId)
      )
      .patch(
        "/environments/:environmentId",
        {
          params: EnvironmentParamsSchema,
          body: UpdateEnvironmentSchema,
          response: responses({ 200: EnvironmentSchema }),
        },
        ({ params, body }) => catalog.updateEnvironment(params.environmentId, body)
      )
      .delete(
        "/environments/:environmentId",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 202: AcceptedSchema }),
        },
        async ({ params, status }) => status(202, await deletion.deleteEnvironment(params.environmentId))
      )

      // Resources (PATCH requires If-Match: <specVersion>)
      .get(
        "/environments/:environmentId/resources",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 200: ResourceListSchema }),
        },
        ({ params }) => catalog.listResources(params.environmentId)
      )
      .post(
        "/environments/:environmentId/resources",
        {
          params: EnvironmentParamsSchema,
          body: CreateResourceSchema,
          response: responses({ 201: ResourceSchema }),
        },
        async ({ params, body, status }) => status(201, await catalog.createResource(params.environmentId, body))
      )
      .get(
        "/resources/:resourceId",
        { params: ResourceParamsSchema, response: responses({ 200: ResourceSchema }) },
        ({ params }) => catalog.resource(params.resourceId)
      )
      .patch(
        "/resources/:resourceId",
        {
          params: ResourceParamsSchema,
          headers: IfMatchHeadersSchema,
          body: UpdateResourceSchema,
          response: responses({ 200: ResourceSchema }),
        },
        ({ params, body, headers }) => catalog.updateResource(params.resourceId, body, headers["if-match"])
      )
      .delete(
        "/resources/:resourceId",
        { params: ResourceParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await deletion.deleteResource(params.resourceId))
      )
      .post(
        "/resources/:resourceId/restart",
        {
          params: ResourceParamsSchema,
          response: responses({ 202: AcceptedSchema }),
        },
        async ({ params, status }) => status(202, await deployments.restart(params.resourceId))
      )
      .post(
        "/resources/:resourceId/stop",
        { params: ResourceParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await deployments.stop(params.resourceId))
      )
      .get(
        "/resources/:resourceId/effective-config",
        {
          params: ResourceParamsSchema,
          response: responses({ 200: EffectiveConfigViewSchema }),
        },
        ({ params }) => catalog.effectiveConfig(params.resourceId)
      )

      // Variables (secret values are never returned). `?profile=preview` on the template
      // environment of the preview policy (M3).
      .get(
        "/environments/:environmentId/variables",
        {
          params: EnvironmentParamsSchema,
          query: VariablesQuerySchema,
          response: responses({ 200: VariableListSchema }),
        },
        ({ params, query }) => catalog.listVariables({ environmentId: params.environmentId, profile: query.profile })
      )
      .put(
        "/environments/:environmentId/variables",
        {
          params: EnvironmentParamsSchema,
          query: VariablesQuerySchema,
          body: PutVariablesSchema,
          response: responses({ 200: VariableListSchema }),
        },
        ({ params, query, body }) =>
          catalog.replaceVariables({ environmentId: params.environmentId, profile: query.profile }, body.variables)
      )
      .get(
        "/resources/:resourceId/variables",
        {
          params: ResourceParamsSchema,
          response: responses({ 200: VariableListSchema }),
        },
        ({ params }) => catalog.listVariables({ resourceId: params.resourceId })
      )
      .put(
        "/resources/:resourceId/variables",
        {
          params: ResourceParamsSchema,
          body: PutVariablesSchema,
          response: responses({ 200: VariableListSchema }),
        },
        ({ params, body }) => catalog.replaceVariables({ resourceId: params.resourceId }, body.variables)
      )

      // Domains
      .get(
        "/resources/:resourceId/domains",
        { params: ResourceParamsSchema, response: responses({ 200: DomainListSchema }) },
        ({ params }) => catalog.listDomains(params.resourceId)
      )
      .post(
        "/resources/:resourceId/domains",
        {
          params: ResourceParamsSchema,
          body: CreateDomainSchema,
          response: responses({ 201: DomainSchema }),
        },
        async ({ params, body, status }) => status(201, await catalog.attachDomain(params.resourceId, body))
      )
      .patch(
        "/domains/:domainId",
        {
          params: DomainParamsSchema,
          body: UpdateDomainSchema,
          response: responses({ 200: DomainSchema }),
        },
        ({ params, body }) => catalog.updateDomain(params.domainId, body)
      )
      .delete(
        "/domains/:domainId",
        { params: DomainParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => status(202, await catalog.detachDomain(params.domainId))
      )

      // Deployments
      .post(
        "/resources/:resourceId/deployments",
        {
          params: ResourceParamsSchema,
          body: CreateDeploymentSchema,
          response: responses({ 202: DeploymentSchema }),
        },
        async ({ params, body, principal, status }) =>
          status(202, await deployments.create(params.resourceId, body, subject(principal)))
      )
      .get(
        "/resources/:resourceId/deployments",
        {
          params: ResourceParamsSchema,
          response: responses({ 200: DeploymentListSchema }),
        },
        ({ params }) => deployments.list(params.resourceId)
      )
      .get(
        "/deployments/:deploymentId",
        {
          params: DeploymentParamsSchema,
          response: responses({ 200: DeploymentDetailSchema }),
        },
        ({ params }) => deployments.get(params.deploymentId)
      )
      .post(
        "/deployments/:deploymentId/cancel",
        {
          params: DeploymentParamsSchema,
          response: responses({ 202: DeploymentSchema }),
        },
        async ({ params, status }) => status(202, await deployments.cancel(params.deploymentId))
      )
      .post(
        "/deployments/:deploymentId/rollback",
        {
          params: DeploymentParamsSchema,
          response: responses({ 202: DeploymentSchema }),
        },
        async ({ params, principal, status }) =>
          status(202, await deployments.rollback(params.deploymentId, subject(principal)))
      )
      .get(
        "/deployments/:deploymentId/events",
        {
          params: DeploymentParamsSchema,
          response: responses({ 200: DeploymentEventListSchema }),
        },
        ({ params }) => deployments.events(params.deploymentId)
      )
      // Server-sent events (`stream=build|runtime`, `follow=true`).
      .get(
        "/deployments/:deploymentId/logs",
        {
          params: DeploymentParamsSchema,
          query: DeploymentLogsQuerySchema,
          response: responses({}),
        },
        ({ params, query, set }) =>
          deployments.logs(params.deploymentId, query, {
            "x-request-id": String(set.headers["x-request-id"] ?? ""),
          })
      )

      // paas.yaml validation (acorn validate)
      .post(
        "/config/validate",
        { body: ValidateConfigSchema, response: responses({ 200: ValidateConfigResultSchema }) },
        ({ body }) => catalog.validateConfig(body)
      )
  );
}
