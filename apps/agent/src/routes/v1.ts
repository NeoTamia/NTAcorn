import {
  AGENT_PATHS,
  AcceptedSchema,
  AcornError,
  AgentCertificateParamsSchema,
  AgentDeploymentLogsQuerySchema,
  AgentEdgeStatsQuerySchema,
  AgentEdgeStatsSchema,
  AgentManualCertificateBodySchema,
  DeploymentLogPageSchema,
  DeploymentParamsSchema,
  AgentHealthSchema,
  AgentLogsQuerySchema,
  ApiProblemSchema,
  CertificateCsrResponseSchema,
  CertificateProbeRequestSchema,
  CertificateProbeResponseSchema,
  InstallCertificateBodySchema,
  InstalledCertificateSchema,
  OperationEventsQuerySchema,
  OperationParamsSchema,
  RemoveResourceBodySchema,
  RuntimeRefBodySchema,
  RuntimeStatusSchema,
  StartOperationBodySchema,
  StartOperationResultSchema,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import type { AgentService } from "../service";

/** Success schema plus the problems an agent route can answer. */
const responses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...success,
  401: ApiProblemSchema,
  403: ApiProblemSchema,
  404: ApiProblemSchema,
  409: ApiProblemSchema,
  422: ApiProblemSchema,
  500: ApiProblemSchema,
  501: ApiProblemSchema,
  503: ApiProblemSchema,
});
const ACCEPTED = { status: "accepted" } as const;

/**
 * Agent protocol v1 (spec M2 3.2), paths from AGENT_PATHS. Every route declares its schemas: they
 * validate the control plane's calls and give RemoteAgent its Eden types. The mTLS client check
 * (I23) happens in the TLS server, before any route.
 */
export function agentRoutes(service: AgentService) {
  return (
    new Elysia({ name: "agent-v1" })
      .get(AGENT_PATHS.health, { response: responses({ 200: AgentHealthSchema }) }, () => service.health())
      .post(
        AGENT_PATHS.operations,
        { body: StartOperationBodySchema, response: responses({ 202: StartOperationResultSchema }) },
        async ({ body, status }) => status(202, await service.startOperation(body))
      )
      // Server-sent events of OperationEvent (`id` = seq), resumed with `after`.
      .get(
        AGENT_PATHS.operationEvents,
        { params: OperationParamsSchema, query: OperationEventsQuerySchema, response: responses({}) },
        ({ params, query, request }) => service.operationEvents(params.operationId, query.after, request.signal)
      )
      .post(
        AGENT_PATHS.operationCancel,
        { params: OperationParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => {
          await service.cancelOperation(params.operationId);
          return status(202, ACCEPTED);
        }
      )
      .post(
        AGENT_PATHS.restart,
        { body: RuntimeRefBodySchema, response: responses({ 202: AcceptedSchema }) },
        async ({ body, status }) => {
          await service.restart(body);
          return status(202, ACCEPTED);
        }
      )
      .post(
        AGENT_PATHS.stop,
        { body: RuntimeRefBodySchema, response: responses({ 202: AcceptedSchema }) },
        async ({ body, status }) => {
          await service.stop(body);
          return status(202, ACCEPTED);
        }
      )
      .post(
        AGENT_PATHS.remove,
        { body: RemoveResourceBodySchema, response: responses({ 202: AcceptedSchema }) },
        async ({ body, status }) => {
          await service.remove(body);
          return status(202, ACCEPTED);
        }
      )
      .post(
        AGENT_PATHS.status,
        { body: RuntimeRefBodySchema, response: responses({ 200: RuntimeStatusSchema }) },
        ({ body }) => service.status(body)
      )
      // Server-sent events of LogLine.
      .get(AGENT_PATHS.logs, { query: AgentLogsQuerySchema, response: responses({}) }, ({ query, request }) =>
        service.logs(query, request.signal)
      )
      .post(
        AGENT_PATHS.certificateProbe,
        { body: CertificateProbeRequestSchema, response: responses({ 200: CertificateProbeResponseSchema }) },
        async ({ body }) => ({ items: await service.probeCertificates(body.hosts) })
      )
      .post(AGENT_PATHS.certificateCsr, { response: responses({ 200: CertificateCsrResponseSchema }) }, () =>
        service.createCsr()
      )
      .put(
        AGENT_PATHS.certificate,
        { body: InstallCertificateBodySchema, response: responses({ 200: InstalledCertificateSchema }) },
        ({ body }) => service.installCertificate(body.certificatePem)
      )
      // M5 (spec M5 3.2): file logs of a deployment (lot AB, M5-E), edge statistics (lot AB, M5-G)
      // and manual certificates (lot AE, M5-L). 501 until the service implements them.
      .get(
        AGENT_PATHS.deploymentLogs,
        {
          params: DeploymentParamsSchema,
          query: AgentDeploymentLogsQuerySchema,
          response: responses({ 200: DeploymentLogPageSchema }),
        },
        ({ params, query }) => m5(service.deploymentLogs, "deployment logs")(params.deploymentId, query)
      )
      .get(
        AGENT_PATHS.edgeStats,
        { query: AgentEdgeStatsQuerySchema, response: responses({ 200: AgentEdgeStatsSchema }) },
        async ({ query }) => ({ items: await m5(service.edgeStats, "edge statistics")(query.since) })
      )
      .put(
        AGENT_PATHS.edgeCertificate,
        {
          params: AgentCertificateParamsSchema,
          body: AgentManualCertificateBodySchema,
          response: responses({ 202: AcceptedSchema }),
        },
        async ({ params, body, status }) => {
          await m5(service.installManualCertificate, "manual certificates")(params.certificateId, body);
          return status(202, ACCEPTED);
        }
      )
      .delete(
        AGENT_PATHS.edgeCertificate,
        { params: AgentCertificateParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ params, status }) => {
          await m5(service.removeManualCertificate, "manual certificates")(params.certificateId);
          return status(202, ACCEPTED);
        }
      )
  );
}

/** An optional M5 method of the service, or NOT_IMPLEMENTED (501) while the lot has not added it. */
function m5<Args extends unknown[], Result>(
  method: ((...args: Args) => Promise<Result>) | undefined,
  what: string
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    if (!method) throw new AcornError("NOT_IMPLEMENTED", `This agent does not serve ${what} yet`);
    return method(...args);
  };
}
