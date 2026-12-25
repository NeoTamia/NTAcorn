import {
  AcceptedSchema,
  ApiProblemSchema,
  CreateDeploymentSchema,
  CreateDomainSchema,
  CreateEnvironmentSchema,
  CreateProjectSchema,
  CreateResourceSchema,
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
  ProjectListSchema,
  ProjectParamsSchema,
  ProjectSchema,
  PutVariablesSchema,
  ResourceListSchema,
  ResourceParamsSchema,
  ResourceSchema,
  UpdateDomainSchema,
  UpdateEnvironmentSchema,
  UpdateInstanceSettingsSchema,
  UpdateProjectSchema,
  UpdateResourceSchema,
  ValidateConfigResultSchema,
  ValidateConfigSchema,
  VariableListSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import type { ProblemOf } from "../problem";

// API v1 skeleton (lot F): every route declares its params, body and response schemas, so the CLI
// and the web app code against the Eden types now. Handlers answer 501 until lot F implements them.

const NOT_IMPLEMENTED = { code: "NOT_IMPLEMENTED", title: "Not implemented yet" } as const;
const UNAUTHORIZED = { code: "UNAUTHORIZED", title: "Authentication required" } as const;

/** Success schema plus the problems every v1 route can answer. */
const responses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...success,
  401: ApiProblemSchema,
  404: ApiProblemSchema,
  409: ApiProblemSchema,
  412: ApiProblemSchema,
  501: ApiProblemSchema,
});

export function v1Routes({ authenticator, problemOf }: { authenticator: Authenticator; problemOf: ProblemOf }) {
  const todo = ({ request }: { request: Request }) => problemOf(request, 501, NOT_IMPLEMENTED);

  return (
    new Elysia({ name: "api-v1", prefix: "/api/v1" })
      .derive(async ({ request }) => ({ principal: await authenticator.authenticate(request) }))
      .onBeforeHandle(({ principal, request }) =>
        principal ? undefined : problemOf(request, 401, UNAUTHORIZED, { detail: "Send Authorization: Bearer <token>" })
      )

      // Instance
      .get("/instance/settings", { response: responses({ 200: InstanceSettingsViewSchema }) }, todo)
      .patch(
        "/instance/settings",
        {
          body: UpdateInstanceSettingsSchema,
          response: responses({ 200: InstanceSettingsViewSchema }),
        },
        todo
      )

      // Projects (creating one also creates its production environment)
      .get("/projects", { response: responses({ 200: ProjectListSchema }) }, todo)
      .post("/projects", { body: CreateProjectSchema, response: responses({ 201: ProjectSchema }) }, todo)
      .get("/projects/:projectId", { params: ProjectParamsSchema, response: responses({ 200: ProjectSchema }) }, todo)
      .patch(
        "/projects/:projectId",
        {
          params: ProjectParamsSchema,
          body: UpdateProjectSchema,
          response: responses({ 200: ProjectSchema }),
        },
        todo
      )
      .delete(
        "/projects/:projectId",
        { params: ProjectParamsSchema, response: responses({ 202: AcceptedSchema }) },
        todo
      )

      // Environments
      .get(
        "/projects/:projectId/environments",
        {
          params: ProjectParamsSchema,
          response: responses({ 200: EnvironmentListSchema }),
        },
        todo
      )
      .post(
        "/projects/:projectId/environments",
        {
          params: ProjectParamsSchema,
          body: CreateEnvironmentSchema,
          response: responses({ 201: EnvironmentSchema }),
        },
        todo
      )
      .get(
        "/environments/:environmentId",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 200: EnvironmentSchema }),
        },
        todo
      )
      .patch(
        "/environments/:environmentId",
        {
          params: EnvironmentParamsSchema,
          body: UpdateEnvironmentSchema,
          response: responses({ 200: EnvironmentSchema }),
        },
        todo
      )
      .delete(
        "/environments/:environmentId",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 202: AcceptedSchema }),
        },
        todo
      )

      // Resources (PATCH requires If-Match: <specVersion>)
      .get(
        "/environments/:environmentId/resources",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 200: ResourceListSchema }),
        },
        todo
      )
      .post(
        "/environments/:environmentId/resources",
        {
          params: EnvironmentParamsSchema,
          body: CreateResourceSchema,
          response: responses({ 201: ResourceSchema }),
        },
        todo
      )
      .get(
        "/resources/:resourceId",
        { params: ResourceParamsSchema, response: responses({ 200: ResourceSchema }) },
        todo
      )
      .patch(
        "/resources/:resourceId",
        {
          params: ResourceParamsSchema,
          headers: IfMatchHeadersSchema,
          body: UpdateResourceSchema,
          response: responses({ 200: ResourceSchema }),
        },
        todo
      )
      .delete(
        "/resources/:resourceId",
        { params: ResourceParamsSchema, response: responses({ 202: AcceptedSchema }) },
        todo
      )
      .post(
        "/resources/:resourceId/restart",
        {
          params: ResourceParamsSchema,
          response: responses({ 202: AcceptedSchema }),
        },
        todo
      )
      .post(
        "/resources/:resourceId/stop",
        { params: ResourceParamsSchema, response: responses({ 202: AcceptedSchema }) },
        todo
      )
      .get(
        "/resources/:resourceId/effective-config",
        {
          params: ResourceParamsSchema,
          response: responses({ 200: EffectiveConfigViewSchema }),
        },
        todo
      )

      // Variables (secret values are never returned)
      .get(
        "/environments/:environmentId/variables",
        {
          params: EnvironmentParamsSchema,
          response: responses({ 200: VariableListSchema }),
        },
        todo
      )
      .put(
        "/environments/:environmentId/variables",
        {
          params: EnvironmentParamsSchema,
          body: PutVariablesSchema,
          response: responses({ 200: VariableListSchema }),
        },
        todo
      )
      .get(
        "/resources/:resourceId/variables",
        {
          params: ResourceParamsSchema,
          response: responses({ 200: VariableListSchema }),
        },
        todo
      )
      .put(
        "/resources/:resourceId/variables",
        {
          params: ResourceParamsSchema,
          body: PutVariablesSchema,
          response: responses({ 200: VariableListSchema }),
        },
        todo
      )

      // Domains
      .get(
        "/resources/:resourceId/domains",
        { params: ResourceParamsSchema, response: responses({ 200: DomainListSchema }) },
        todo
      )
      .post(
        "/resources/:resourceId/domains",
        {
          params: ResourceParamsSchema,
          body: CreateDomainSchema,
          response: responses({ 201: DomainSchema }),
        },
        todo
      )
      .patch(
        "/domains/:domainId",
        {
          params: DomainParamsSchema,
          body: UpdateDomainSchema,
          response: responses({ 200: DomainSchema }),
        },
        todo
      )
      .delete("/domains/:domainId", { params: DomainParamsSchema, response: responses({ 202: AcceptedSchema }) }, todo)

      // Deployments
      .post(
        "/resources/:resourceId/deployments",
        {
          params: ResourceParamsSchema,
          body: CreateDeploymentSchema,
          response: responses({ 202: DeploymentSchema }),
        },
        todo
      )
      .get(
        "/resources/:resourceId/deployments",
        {
          params: ResourceParamsSchema,
          response: responses({ 200: DeploymentListSchema }),
        },
        todo
      )
      .get(
        "/deployments/:deploymentId",
        {
          params: DeploymentParamsSchema,
          response: responses({ 200: DeploymentDetailSchema }),
        },
        todo
      )
      .post(
        "/deployments/:deploymentId/cancel",
        {
          params: DeploymentParamsSchema,
          response: responses({ 202: DeploymentSchema }),
        },
        todo
      )
      .post(
        "/deployments/:deploymentId/rollback",
        {
          params: DeploymentParamsSchema,
          response: responses({ 202: DeploymentSchema }),
        },
        todo
      )
      .get(
        "/deployments/:deploymentId/events",
        {
          params: DeploymentParamsSchema,
          response: responses({ 200: DeploymentEventListSchema }),
        },
        todo
      )
      // Server-sent events (`stream=build|runtime`, `follow=true`).
      .get(
        "/deployments/:deploymentId/logs",
        {
          params: DeploymentParamsSchema,
          query: DeploymentLogsQuerySchema,
          response: responses({}),
        },
        todo
      )

      // paas.yaml validation (acorn validate)
      .post(
        "/config/validate",
        { body: ValidateConfigSchema, response: responses({ 200: ValidateConfigResultSchema }) },
        todo
      )
  );
}
