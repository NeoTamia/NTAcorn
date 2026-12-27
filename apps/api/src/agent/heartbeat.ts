import {
  AcornError,
  DEFAULT_HEARTBEAT_MS,
  MISSED_HEARTBEATS_OFFLINE,
  type AgentHealth,
  type Server,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { ServerRepository } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";
import type { ServerAgents } from "./registry";

// Heartbeat of the remote servers (spec M2 2.2): a health call per joined server every interval.
// MISSED_HEARTBEATS_OFFLINE failures in a row turn an online server offline; one success turns a
// pending or offline server online, and the control plane then reconciles it. The local server is
// in-process and never checked.

export interface HeartbeatOptions {
  servers: Pick<ServerRepository, "list" | "get" | "markSeen" | "transition">;
  agents: Pick<ServerAgents, "agentOf" | "remember" | "forget">;
  /** ACORN_AGENT_HEARTBEAT_MS. */
  intervalMs?: number | undefined;
  /** Limit of one health call. Default the interval, at most 10 s. */
  timeoutMs?: number | undefined;
  /** A server just went online (after its join or an outage). Not awaited. */
  onOnline?: ((server: Server) => void | Promise<void>) | undefined;
  /** M5: `server.status_changed` on each transition, which the notifications follow (agent disconnected). */
  bus?: EventBus | undefined;
  log?: Logger | undefined;
}

export interface HeartbeatMonitor {
  start(): void;
  stop(): Promise<void>;
  /** One heartbeat of every joined remote server (also run every interval). */
  tick(): Promise<void>;
  /** One heartbeat of one server, for instance right after its join. */
  check(serverId: string): Promise<Server | null>;
}

/** The only failure a heartbeat reports before the agent proved its identity (L5). */
export const HEARTBEAT_FAILED = "The agent did not answer the heartbeat";

const checked = (server: Server) =>
  server.kind === "remote" &&
  server.endpoint !== undefined &&
  server.certificateFingerprint !== undefined &&
  server.status !== "removing";

export function createHeartbeatMonitor(options: HeartbeatOptions): HeartbeatMonitor {
  const { servers, agents } = options;
  const log = options.log ?? defaultLog;
  const intervalMs = options.intervalMs ?? DEFAULT_HEARTBEAT_MS;
  const timeoutMs = options.timeoutMs ?? Math.min(intervalMs, 10_000);
  const misses = new Map<string, number>();
  const inFlight = new Map<string, Promise<Server | null>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = true;

  async function health(server: Server): Promise<AgentHealth> {
    const agent = agents.agentOf(server);
    if (!agent) throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} has no agent`);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      let answer: AgentHealth;
      try {
        answer = await Promise.race([
          agent.health(),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("timeout")), timeoutMs);
          }),
        ]);
      } catch {
        // Security review L5: whoever joined chose the endpoint, so a refused connection, a
        // timeout, a TLS failure and an invalid answer all read the same, telling no port state.
        throw new AcornError("AGENT_UNREACHABLE", HEARTBEAT_FAILED);
      }
      if (!answer.ok) throw new AcornError("AGENT_UNREACHABLE", "The agent reports it is unhealthy");
      // An agent answering for another server holds a certificate of this CA, but not this identity.
      if (answer.serverId !== undefined && answer.serverId !== server.id)
        throw new AcornError("AGENT_REJECTED", "The agent answers for another server");
      return answer;
    } finally {
      clearTimeout(deadline);
    }
  }

  async function missed(server: Server, error: unknown): Promise<Server | null> {
    const count = (misses.get(server.id) ?? 0) + 1;
    misses.set(server.id, count);
    log("warn", "server.heartbeat_missed", { serverId: server.id, missed: count, ...errorFields(error) });
    if (server.status !== "online" || count < MISSED_HEARTBEATS_OFFLINE) return server;
    const offline = await servers.transition(server.id, "online", "offline");
    if (!offline) return servers.get(server.id);
    agents.remember(offline);
    log("warn", "server.offline", { serverId: server.id, missed: count });
    await options.bus?.emit("server.status_changed", {
      serverId: offline.id,
      slug: offline.slug,
      from: "online",
      to: "offline",
    });
    return offline;
  }

  async function seen(server: Server, answer: AgentHealth): Promise<Server | null> {
    misses.delete(server.id);
    // The certificate expiry the agent reports is not stored (L6): the join and the renewal store
    // the one of the certificate the CA signed, which schedules the renewal.
    const marked = await servers.markSeen(server.id, {
      agentVersion: answer.agentVersion,
      dockerVersion: answer.dockerVersion,
    });
    if (!marked) return null;
    if (marked.status === "online" || marked.status === "removing") {
      agents.remember(marked);
      return marked;
    }
    const online = await servers.transition(marked.id, marked.status, "online");
    // Another heartbeat or a request moved it meanwhile: keep what the database holds.
    const current = online ?? (await servers.get(marked.id));
    if (current) agents.remember(current);
    if (online) {
      log("info", "server.online", { serverId: online.id, from: marked.status });
      await options.bus?.emit("server.status_changed", {
        serverId: online.id,
        slug: online.slug,
        from: marked.status,
        to: "online",
      });
      void Promise.resolve()
        .then(() => options.onOnline?.(online))
        .catch(error => log("error", "server.online_hook_failed", { serverId: online.id, ...errorFields(error) }));
    }
    return current;
  }

  async function beat(server: Server): Promise<Server | null> {
    let answer: AgentHealth;
    try {
      answer = await health(server);
    } catch (error) {
      return missed(server, error);
    }
    return seen(server, answer);
  }

  /** One heartbeat per server at a time: a slow agent never stacks calls. */
  function once(server: Server): Promise<Server | null> {
    const current = inFlight.get(server.id);
    if (current) return current;
    const beating = beat(server)
      .catch(error => {
        log("error", "server.heartbeat_failed", { serverId: server.id, ...errorFields(error) });
        return null;
      })
      .finally(() => inFlight.delete(server.id));
    inFlight.set(server.id, beating);
    return beating;
  }

  async function tick(): Promise<void> {
    const all = await servers.list();
    const ids = new Set(all.map(server => server.id));
    for (const id of misses.keys()) if (!ids.has(id)) misses.delete(id);
    for (const server of all) agents.remember(server);
    await Promise.all(all.filter(checked).map(once));
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick()
        .catch(error => log("error", "server.heartbeat_failed", errorFields(error)))
        .finally(schedule);
    }, intervalMs);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
      await Promise.allSettled(inFlight.values());
    },
    tick,
    async check(serverId) {
      const server = await servers.get(serverId);
      if (!server || !checked(server)) return server;
      return once(server);
    },
  };
}
