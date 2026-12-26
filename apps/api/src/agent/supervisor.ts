import { LOCAL_SERVER_ID, type CertificateAuthority, type Server } from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { Repositories, ServerRepository } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";
import {
  createCertificatePoller,
  createCertificateRenewal,
  type CertificatePoller,
  type CertificateRenewal,
} from "./certificates";
import { createHeartbeatMonitor, type HeartbeatMonitor } from "./heartbeat";
import { reconcileServer } from "./reconcile";
import type { ServerAgents } from "./registry";

// Background work on the servers of the control plane (spec M2 2.2, 4.3, NTA-82, NTA-84): heartbeat,
// reconcile of a server that comes online, certificate probes and agent certificate renewal.

export interface ServerSupervisorOptions {
  repositories: Repositories;
  agents: ServerAgents;
  instanceId: string;
  certificateAuthority: CertificateAuthority;
  bus?: EventBus | undefined;
  /** ACORN_AGENT_HEARTBEAT_MS. */
  heartbeatMs?: number | undefined;
  heartbeatTimeoutMs?: number | undefined;
  certificatePollMs?: number | undefined;
  activationProbeDelaysMs?: number[] | undefined;
  renewalIntervalMs?: number | undefined;
  /** Delay of the first health check after a join, while the agent starts serving mTLS. Default 1 s. */
  joinCheckDelayMs?: number | undefined;
  log?: Logger | undefined;
}

export interface ServerSupervisor {
  heartbeat: HeartbeatMonitor;
  certificates: CertificatePoller;
  renewal: CertificateRenewal;
  /** Resolves once the reconciles started by servers coming online are done (tests, shutdown). */
  idle(): Promise<void>;
  /** A server joined: its first health check comes soon, not at the next heartbeat. */
  joined(server: Server): void;
  start(): void;
  stop(): Promise<void>;
}

/**
 * The local server follows ACORN_LOCAL_AGENT (M2-E): `offline` when the control plane runs no
 * workload, so deployments to it fail at once (I24) and `acorn server list` shows it.
 */
export async function syncLocalServer(
  servers: Pick<ServerRepository, "get" | "transition">,
  enabled: boolean
): Promise<Server | null> {
  const local = await servers.get(LOCAL_SERVER_ID);
  if (!local) return null;
  if (enabled && local.status === "offline") return (await servers.transition(local.id, "offline", "online")) ?? local;
  if (!enabled && local.status === "online") return (await servers.transition(local.id, "online", "offline")) ?? local;
  return local;
}

export function createServerSupervisor(options: ServerSupervisorOptions): ServerSupervisor {
  const { repositories, agents } = options;
  const log = options.log ?? defaultLog;
  const reconciles = new Map<string, Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const certificates = createCertificatePoller({
    repositories,
    agents,
    bus: options.bus,
    intervalMs: options.certificatePollMs,
    activationDelaysMs: options.activationProbeDelaysMs,
    log,
  });

  /** Back online: repair the node (repair only, the worker runs), then probe its certificates. */
  function cameOnline(server: Server): Promise<void> {
    const current = reconciles.get(server.id);
    if (current) return current;
    const agent = agents.agentOf(server);
    if (!agent) return Promise.resolve();
    const task = (async () => {
      await reconcileServer({
        repositories,
        agent,
        instanceId: options.instanceId,
        serverId: server.id,
        repairOnly: true,
        log,
      });
      await certificates
        .pollServer(server)
        .catch(error => log("warn", "certificates.probe_failed", { serverId: server.id, ...errorFields(error) }));
    })().finally(() => reconciles.delete(server.id));
    reconciles.set(server.id, task);
    return task;
  }

  const heartbeat = createHeartbeatMonitor({
    servers: repositories.servers,
    agents,
    intervalMs: options.heartbeatMs,
    timeoutMs: options.heartbeatTimeoutMs,
    onOnline: cameOnline,
    bus: options.bus,
    log,
  });

  const renewal = createCertificateRenewal({
    repositories,
    agents,
    ca: options.certificateAuthority,
    intervalMs: options.renewalIntervalMs,
    log,
  });

  return {
    heartbeat,
    certificates,
    renewal,
    async idle() {
      while (reconciles.size > 0) await Promise.allSettled(reconciles.values());
    },
    joined(server) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        void heartbeat.check(server.id);
      }, options.joinCheckDelayMs ?? 1_000);
      timers.add(timer);
    },
    start() {
      heartbeat.start();
      certificates.start();
      renewal.start();
    },
    async stop() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all([heartbeat.stop(), certificates.stop(), renewal.stop()]);
      await Promise.allSettled(reconciles.values());
    },
  };
}
