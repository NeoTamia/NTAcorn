import {
  AcornError,
  LOCAL_SERVER_ID,
  withServerLabels,
  type AgentClient,
  type BackupEndpoint,
  type BackupTransfer,
  type BackupTransferContext,
  type BackupTransferResult,
  type Builder,
  type CertificateProbeResult,
  type RuntimeAdapter,
  type RuntimeResourceRef,
  type TerminalChannel,
  type TerminalOpenOptions,
} from "@neotamia/ntacorn-contracts";
import type { Registry } from "@neotamia/ntacorn-core";
import type { ManualCertificateInstaller } from "@neotamia/ntacorn-edge-caddy/certificates";

/** TLS probe of the local edge, one result per host (M2-G). */
export type CertificateProbe = (hosts: string[]) => Promise<CertificateProbeResult[]>;

export interface LocalAgentOptions {
  /** Builders of the control plane, by build type. Without them every build is refused. */
  builders?: Registry<Builder> | undefined;
  /** Probe of the local acorn-caddy (bootstrap: lot K's prober). Default `pendingProbe`. */
  probeCertificates?: CertificateProbe | undefined;
  /** Interactive exec in the local containers (M4-E, createDockerTerminals of runtime-docker). Absent: no terminal. */
  openTerminal?: ((ref: RuntimeResourceRef, options: TerminalOpenOptions) => Promise<TerminalChannel>) | undefined;
  /** M5 (lot AD): backup, restore and seed transfers on the local engine. Absent: no backups. */
  transferBackup?:
    ((transfer: BackupTransfer, ctx: BackupTransferContext) => Promise<BackupTransferResult>) | undefined;
  /** Manual certificates of the local edge (M5-L, lot AE). Absent: refused as NOT_IMPLEMENTED. */
  manualCertificates?: Pick<ManualCertificateInstaller, "install" | "remove"> | undefined;
  /**
   * M5 (lot AB): the file logs and edge statistics of the local node (observability/node.ts), whose
   * runtime is the one given here. Absent: the M5 log methods are absent too.
   */
  logs?: LocalAgentLogs | undefined;
}

/**
 * What the LocalAgent needs of the node logs of the control plane's host. Build lines are not
 * written twice on this host: the control plane's build log is the local node's.
 */
export interface LocalAgentLogs {
  readDeploymentLogs: NonNullable<AgentClient["readDeploymentLogs"]>;
  edgeStats: NonNullable<AgentClient["edgeStats"]>;
}

/** The server label on the specs of a transfer's sources, as a local deploy applies them (I25). */
function onLocalServer(transfer: BackupTransfer): BackupTransfer {
  const endpoint = (side: BackupEndpoint): BackupEndpoint =>
    side.kind === "source"
      ? { kind: "source", subject: { ...side.subject, spec: withServerLabels(side.subject.spec, LOCAL_SERVER_ID) } }
      : side;
  return { ...transfer, from: endpoint(transfer.from), to: endpoint(transfer.to) };
}

/** Every host stays `pending`, as in M1: what a LocalAgent without a prober answers. */
export const pendingProbe: CertificateProbe = async hosts => {
  const checkedAt = new Date().toISOString();
  return hosts.map(host => ({
    host,
    state: "pending" as const,
    checkedAt,
    message: "The local server does not probe certificates yet",
  }));
};

/**
 * In-process agent of the `local` server (Q3, M2-E): the control plane drives the local Docker engine
 * through the RuntimeAdapter. Remote servers get a RemoteAgent speaking the same AgentClient protocol
 * over mTLS (M2). What it deploys carries the label of the local server (I25); objects without the
 * label, such as networks a reconcile recreates, belong to the local server too (isOnServer).
 */
export function createLocalAgent(
  runtime: RuntimeAdapter,
  {
    builders,
    probeCertificates = pendingProbe,
    openTerminal,
    transferBackup,
    manualCertificates,
    logs,
  }: LocalAgentOptions = {}
): AgentClient {
  return {
    ...(openTerminal ? { openTerminal } : {}),
    ...(transferBackup
      ? { transferBackup: (_idempotencyKey, transfer, ctx) => transferBackup(onLocalServer(transfer), ctx) }
      : {}),
    ...(logs ? { readDeploymentLogs: logs.readDeploymentLogs, edgeStats: logs.edgeStats } : {}),
    // M5-L: the API validated the upload; the installer writes it into the local acorn-caddy.
    ...(manualCertificates
      ? {
          installManualCertificate: (certificateId, body) => manualCertificates.install(certificateId, body),
          removeManualCertificate: certificateId => manualCertificates.remove(certificateId),
        }
      : {}),
    async deploy(spec, ctx) {
      const labelled = withServerLabels(spec, LOCAL_SERVER_ID);
      const applied = await runtime.apply(labelled, ctx);
      ctx.emit({ type: "step", message: "Verifying health", data: { step: "verify" } });
      const verified = await runtime.verify(labelled, ctx);
      return { ...applied, ...verified };
    },
    restart: ref => runtime.restart(ref),
    stop: ref => runtime.stop(ref),
    remove: (ref, options) => runtime.remove(ref, options),
    logs: (ref, options) => runtime.logs(ref, options),
    reconcile: (desired, ctx) => runtime.reconcile(desired, ctx),
    async health() {
      return { ok: true, runtime: runtime.kind, serverId: LOCAL_SERVER_ID };
    },
    // The control plane fetched the source on this same host to read paas.yaml: the local builders
    // reuse that checkout (request.source.path), so M1 builds are unchanged and nothing is cloned
    // twice. `ctx.credential` is only for agents that clone themselves.
    async build(request, ctx) {
      const builder = builders?.find(request.build.type);
      if (!builder)
        throw new AcornError("UNSUPPORTED_BUILD_TYPE", `Builds of type ${request.build.type} are not supported`);
      return builder.build(request, { signal: ctx.signal, log: ctx.log });
    },
    probeCertificates: hosts => probeCertificates(hosts),
  };
}
