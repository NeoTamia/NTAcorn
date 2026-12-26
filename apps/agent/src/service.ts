import {
  AcornError,
  validateStartOperation,
  type AgentDeploymentLogsQuery,
  type AgentHealth,
  type AgentLogsQuery,
  type AgentManualCertificateBody,
  type DeploymentLogPage,
  type EdgeStatsMinute,
  type CertificateCsrResponse,
  type CertificateProbeResult,
  type InstalledCertificate,
  type RemoveResourceBody,
  type RuntimeAdapter,
  type RuntimeRefBody,
  type RuntimeResourceRef,
  type RuntimeStatus,
  type StartOperationBody,
  type StartOperationResult,
} from "@neotamia/ntacorn-contracts";
import type { CertificateProber } from "@neotamia/ntacorn-edge-caddy";
import type { NodeLogs } from "@neotamia/ntacorn-logs";
import type { CertificateRenewal } from "./certificates";
import type { EdgeCertificates } from "./edge-certificates";
import type { NodeHealthProbe } from "./health";
import type { OperationManager } from "./operations";
import { sseResponse, type SseMessage } from "./sse";

/**
 * What the routes of the agent delegate to (lot K). Errors are AcornError with a stable code, sent
 * back as RFC 9457 problems. Streams are server-sent event responses built by the service.
 */
export interface AgentService {
  health(): Promise<AgentHealth>;
  /** Idempotent by `idempotencyKey`: the same key returns the existing operation. */
  startOperation(body: StartOperationBody): Promise<StartOperationResult>;
  /** SSE of OperationEvent with a seq greater than `after`, then the live ones until the end. */
  operationEvents(operationId: string, after: number | undefined, signal: AbortSignal): Response;
  cancelOperation(operationId: string): Promise<void>;
  restart(ref: RuntimeRefBody): Promise<void>;
  stop(ref: RuntimeRefBody): Promise<void>;
  remove(body: RemoveResourceBody): Promise<void>;
  status(ref: RuntimeRefBody): Promise<RuntimeStatus>;
  /** SSE of LogLine. */
  logs(query: AgentLogsQuery, signal: AbortSignal): Response;
  probeCertificates(hosts: string[]): Promise<CertificateProbeResult[]>;
  createCsr(): Promise<CertificateCsrResponse>;
  installCertificate(certificatePem: string): Promise<InstalledCertificate>;
  // M5 (spec M5 3.2): optional until their lot adds them; the routes answer 501 meanwhile.
  /** One page of a deployment's file log (lot AB, M5-E). */
  deploymentLogs?(deploymentId: string, query: AgentDeploymentLogsQuery): Promise<DeploymentLogPage>;
  /** Per-minute statistics of the node's edge (lot AB, M5-G). */
  edgeStats?(since: string | undefined): Promise<EdgeStatsMinute[]>;
  /** Writes a manual certificate where acorn-caddy reads it (lot AE, M5-L). */
  installManualCertificate?(certificateId: string, body: AgentManualCertificateBody): Promise<void>;
  removeManualCertificate?(certificateId: string): Promise<void>;
}

export interface AgentServiceDependencies {
  serverId: string;
  instanceId: string;
  agentVersion: string;
  edgeContainer: string;
  runtime: RuntimeAdapter;
  operations: OperationManager;
  prober: CertificateProber;
  renewal: CertificateRenewal;
  nodeHealth: NodeHealthProbe;
  /** notAfter of the certificate in use, which changes on renewal. */
  certificateExpiresAt(): string;
  /** File logs and edge statistics of the node (lot AB, logs/). */
  logs?: Pick<NodeLogs, "deploymentLogs" | "edgeStats"> | undefined;
  /** Manual certificates of the edge (lot AE, M5-L). */
  edgeCertificates?: EdgeCertificates | undefined;
}

/** The resource reference of a request body, without the fields of other payloads. */
function refOf(input: RuntimeResourceRef): RuntimeResourceRef {
  return {
    instanceId: input.instanceId,
    projectId: input.projectId,
    environmentId: input.environmentId,
    resourceId: input.resourceId,
    ...(input.serverId === undefined ? {} : { serverId: input.serverId }),
  };
}

export function createAgentService(dependencies: AgentServiceDependencies): AgentService {
  const { runtime, operations, serverId, instanceId } = dependencies;

  /** Refused before any stream starts, so that a bad reference answers a problem, not an event. */
  function checkRef(ref: RuntimeResourceRef): RuntimeResourceRef {
    if (ref.instanceId !== instanceId)
      throw new AcornError("VALIDATION_ERROR", "The resource reference belongs to another NTAcorn instance");
    if (ref.serverId !== undefined && ref.serverId !== serverId)
      throw new AcornError("VALIDATION_ERROR", "The resource reference belongs to another server");
    return refOf(ref);
  }

  return {
    async health() {
      const node = await dependencies.nodeHealth();
      return {
        ok: node.dockerReachable,
        runtime: runtime.kind,
        ...(node.dockerVersion ? { version: node.dockerVersion, dockerVersion: node.dockerVersion } : {}),
        edge: { container: dependencies.edgeContainer, running: node.edgeRunning },
        serverId,
        agentVersion: dependencies.agentVersion,
        certificateExpiresAt: dependencies.certificateExpiresAt(),
      };
    },

    async startOperation(body) {
      const issues = validateStartOperation(body);
      if (issues.length > 0) throw new AcornError("VALIDATION_ERROR", issues[0]?.message ?? "Invalid operation");
      return operations.start(body);
    },

    operationEvents(operationId, after, signal) {
      const events = operations.events(operationId, after, signal);
      return sseResponse(
        (async function* (): AsyncGenerator<SseMessage> {
          for await (const entry of events) yield { id: entry.seq, data: entry };
        })(),
        signal
      );
    },

    cancelOperation: operationId => operations.cancel(operationId),
    restart: ref => runtime.restart(checkRef(ref)),
    stop: ref => runtime.stop(checkRef(ref)),
    remove: body => runtime.remove(checkRef(body), { volumes: body.volumes }),
    status: async ref => runtime.status(checkRef(ref)),

    logs(query, signal) {
      const ref = checkRef(query);
      const lines = runtime.logs(ref, {
        ...(query.follow === undefined ? {} : { follow: query.follow }),
        ...(query.tail === undefined ? {} : { tail: query.tail }),
        ...(query.since === undefined ? {} : { since: query.since }),
        ...(query.service === undefined ? {} : { service: query.service }),
      });
      return sseResponse(
        (async function* (): AsyncGenerator<SseMessage> {
          for await (const line of lines) yield { data: line };
        })(),
        signal
      );
    },

    probeCertificates: hosts => dependencies.prober.probe(hosts),
    createCsr: () => dependencies.renewal.createCsr(),
    installCertificate: certificatePem => dependencies.renewal.install(certificatePem),
    ...(dependencies.edgeCertificates
      ? {
          installManualCertificate: dependencies.edgeCertificates.install,
          removeManualCertificate: dependencies.edgeCertificates.remove,
        }
      : {}),
    ...(dependencies.logs ? logMethods(dependencies.logs) : {}),
  };
}

/** The M5 methods of lot AB (M5-E, M5-G). */
function logMethods(
  logs: Pick<NodeLogs, "deploymentLogs" | "edgeStats">
): Pick<AgentService, "deploymentLogs" | "edgeStats"> {
  return {
    deploymentLogs: (deploymentId, query) => logs.deploymentLogs(deploymentId, query),
    edgeStats: since => logs.edgeStats(since),
  };
}
