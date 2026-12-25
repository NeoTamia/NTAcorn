import type {
  AgentHealth,
  AgentLogsQuery,
  CertificateCsrResponse,
  CertificateProbeResult,
  InstalledCertificate,
  RemoveResourceBody,
  RuntimeRefBody,
  RuntimeStatus,
  StartOperationBody,
  StartOperationResult,
} from "@neotamia/ntacorn-contracts";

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
}
