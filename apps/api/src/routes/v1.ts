import {
  AcceptedSchema,
  ApiProblemSchema,
  CreateDeploymentSchema,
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
  DomainListSchema,
  DomainParamsSchema,
  DomainSchema,
  EffectiveConfigViewSchema,
  EnvironmentListSchema,
  EnvironmentParamsSchema,
  EnvironmentSchema,
  IfMatchHeadersSchema,
  InstanceSettingsViewSchema,
  JoinRequestSchema,
  JoinResponseSchema,
  ProjectListSchema,
  ProjectParamsSchema,
  ProjectSchema,
  PutVariablesSchema,
  ResourceListSchema,
  ResourceParamsSchema,
  ResourceSchema,
  RotateJoinTokenResultSchema,
  ServerListSchema,
  ServerParamsSchema,
  ServerSchema,
  UpdateDomainSchema,
  UpdateEnvironmentSchema,
  UpdateInstanceSettingsSchema,
  UpdateProjectSchema,
  UpdateResourceSchema,
  UpdateServerSchema,
  ValidateConfigResultSchema,
  ValidateConfigSchema,
  VariableListSchema,
  AcornError,
  type Authenticator,
  type Principal,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import type { ControlPlane } from "../control-plane";
import type { ProblemOf } from "../problem";

// API v1 (lot F): every route declares its params, body and response schemas, which drive validation,
// the OpenAPI document and the Eden types. Handlers delegate to the control plane services; their
// AcornError is turned into a problem document by the app's error handler.

const UNAUTHORIZED = { code: "UNAUTHORIZED", title: "Authentication required" } as const;

/** The guard below answers 401 first; this only narrows the type. */
function subject(principal: Principal | null): Principal {
  if (!principal) throw new AcornError("UNAUTHORIZED", "Authentication required");
  return principal;
}

/** Success schema plus the problems every v1 route can answer. */
const responses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...success,
  401: ApiProblemSchema,
  404: ApiProblemSchema,
  403: ApiProblemSchema,
  409: ApiProblemSchema,
  412: ApiProblemSchema,
  422: ApiProblemSchema,
  500: ApiProblemSchema,
  501: ApiProblemSchema,
  502: ApiProblemSchema,
  503: ApiProblemSchema,
});

export function v1Routes({
  authenticator,
  problemOf,
  controlPlane,
}: {
  authenticator: Authenticator;
  problemOf: ProblemOf;
  controlPlane: ControlPlane;
}) {
  const { catalog, deployments, deletion, servers } = controlPlane;

  return (
    new Elysia({ name: "api-v1", prefix: "/api/v1" })
      // Agent join (spec M2 4.3): registered before the admin guard, since the agent holds no admin
      // token. The one-time join token in the body authenticates it (I22).
      .post("/agents/join", { body: JoinRequestSchema, response: responses({ 200: JoinResponseSchema }) }, ({ body }) =>
        servers.join(body)
      )

      .derive(async ({ request }) => ({ principal: await authenticator.authenticate(request) }))
      .onBeforeHandle(({ principal, request }) =>
        principal ? undefined : problemOf(request, 401, UNAUTHORIZED, { detail: "Send Authorization: Bearer <token>" })
      )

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

      // Variables (secret values are never returned)
      .get(
        "/environments/:environmentId/variables",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 200: VariableListSchema }),
        },
        ({ params }) => catalog.listVariables({ environmentId: params.environmentId })
      )
      .put(
        "/environments/:environmentId/variables",
        {
          params: EnvironmentParamsSchema,
          body: PutVariablesSchema,
          response: responses({ 200: VariableListSchema }),
        },
        ({ params, body }) => catalog.replaceVariables({ environmentId: params.environmentId }, body.variables)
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
