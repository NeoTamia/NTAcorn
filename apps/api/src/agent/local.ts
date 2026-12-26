import {
  AcornError,
  LOCAL_SERVER_ID,
  withServerLabels,
  type AgentClient,
  type Builder,
  type CertificateProbeResult,
  type LogSink,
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
  /** Interactive exec in the local containers (M4-E, terminal/docker.ts). Absent: no terminal. */
  openTerminal?: ((ref: RuntimeResourceRef, options: TerminalOpenOptions) => Promise<TerminalChannel>) | undefined;
  /** Manual certificates of the local edge (M5-L, lot AE). Absent: refused as NOT_IMPLEMENTED. */
  manualCertificates?: Pick<ManualCertificateInstaller, "install" | "remove"> | undefined;
  /**
   * M5 (lot AB): the file logs and edge statistics of the local node (observability/node.ts), whose
   * runtime is the one given here. Absent: the M5 log methods are absent too.
   */
  logs?: LocalAgentLogs | undefined;
}

/** What the LocalAgent needs of the node logs of the control plane's host. */
export interface LocalAgentLogs {
  buildSink(target: { resourceId: string; deploymentId: string; projectId: string; environmentId: string }): LogSink;
  readDeploymentLogs: NonNullable<AgentClient["readDeploymentLogs"]>;
  edgeStats: NonNullable<AgentClient["edgeStats"]>;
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
  { builders, probeCertificates = pendingProbe, openTerminal, manualCertificates, logs }: LocalAgentOptions = {}
): AgentClient {
  return {
    ...(openTerminal ? { openTerminal } : {}),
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
      // M5-E: the build output also goes to the node's file log of the deployment.
      const file = logs?.buildSink(request);
      const log: LogSink = file
        ? {
            write: line => {
              file.write(line);
              ctx.log.write(line);
            },
          }
        : ctx.log;
      return builder.build(request, { signal: ctx.signal, log });
    },
    probeCertificates: hosts => probeCertificates(hosts),
  };
}
