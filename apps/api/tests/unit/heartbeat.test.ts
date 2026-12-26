import { describe, expect, test } from "bun:test";
import {
  AcornError,
  canTransitionServer,
  type AgentClient,
  type Server,
  type ServerStatus,
} from "@neotamia/ntacorn-contracts";
import { createEventBus } from "@neotamia/ntacorn-core";
import type { ServerRepository } from "@neotamia/ntacorn-database";
import { createFakeAgent, createFakeCertificateAuthority, untilAborted } from "@neotamia/ntacorn-test-utils";
import { createCertificateRenewal } from "@/agent/certificates";
import { createHeartbeatMonitor } from "@/agent/heartbeat";
import type { RemoteAgentConnection } from "@/agent/registry";

const ID = "0194d2f0-0000-7000-8000-0000000000aa";

/** In-memory ServerRepository: what the heartbeat and the renewal call. */
function memoryServers(initial: Partial<Server> = {}) {
  const now = new Date();
  const rows = new Map<string, Server>([
    [
      ID,
      {
        id: ID,
        slug: "node-2",
        name: "Node 2",
        kind: "remote",
        status: "online",
        endpoint: "https://10.0.0.2:7443",
        certificateFingerprint: "a".repeat(64),
        createdAt: now,
        updatedAt: now,
        ...initial,
      },
    ],
  ]);
  const repository: Pick<ServerRepository, "list" | "get" | "markSeen" | "transition" | "setIdentity"> = {
    list: async () => [...rows.values()],
    get: async id => rows.get(id) ?? null,
    async markSeen(id, seen = {}) {
      const row = rows.get(id);
      if (!row) return null;
      const next = {
        ...row,
        ...Object.fromEntries(Object.entries(seen).filter(([, v]) => v !== undefined)),
        lastSeenAt: new Date(),
      };
      rows.set(id, next);
      return next;
    },
    async transition(id, from: ServerStatus, to: ServerStatus) {
      if (!canTransitionServer(from, to)) throw new AcornError("CONFIG_CONFLICT", "refused");
      const row = rows.get(id);
      if (!row || row.status !== from) return null;
      const next = { ...row, status: to };
      rows.set(id, next);
      return next;
    },
    async setIdentity(id, identity) {
      const row = rows.get(id);
      if (!row) return null;
      const next = { ...row, ...identity };
      rows.set(id, next);
      return next;
    },
  };
  return { rows, repository };
}

function monitor(agent: AgentClient, initial: Partial<Server> = {}) {
  const { rows, repository } = memoryServers(initial);
  const online: Server[] = [];
  const remembered: Server[] = [];
  const bus = createEventBus();
  const changes: string[] = [];
  bus.on("server.status_changed", change => {
    changes.push(`${change.slug}:${change.from}->${change.to}`);
  });
  const heartbeat = createHeartbeatMonitor({
    servers: repository,
    agents: {
      agentOf: () => agent,
      remember: server => remembered.push(server),
      forget: () => undefined,
    },
    timeoutMs: 50,
    onOnline: server => {
      online.push(server);
    },
    bus,
    log: () => undefined,
  });
  return { rows, heartbeat, online, remembered, changes };
}

describe("heartbeat monitor", () => {
  test("three missed heartbeats turn an online server offline; one success brings it back online", async () => {
    const agent = createFakeAgent();
    let down = true;
    const health = agent.health.bind(agent);
    agent.health = async () => {
      if (down) throw new AcornError("AGENT_UNREACHABLE", "refused");
      return { ...(await health()), agentVersion: "0.2.0" };
    };
    const { rows, heartbeat, online, changes } = monitor(agent);
    await heartbeat.tick();
    await heartbeat.tick();
    expect(rows.get(ID)?.status).toBe("online");
    await heartbeat.tick();
    expect(rows.get(ID)?.status).toBe("offline");
    down = false;
    await heartbeat.tick();
    await Bun.sleep(0);
    expect(rows.get(ID)).toMatchObject({ status: "online", agentVersion: "0.2.0", lastSeenAt: expect.any(Date) });
    expect(online.map(server => server.status)).toEqual(["online"]);
    // M5: the notifications follow these transitions (agent disconnected).
    expect(changes).toEqual(["node-2:online->offline", "node-2:offline->online"]);
  });

  test("a hanging agent times out, an unhealthy one is a miss too", async () => {
    const agent = createFakeAgent();
    let mode: "hang" | "unhealthy" = "hang";
    agent.health = async () =>
      mode === "hang" ? untilAborted(new AbortController().signal) : { ok: false, runtime: "docker" };
    const { rows, heartbeat } = monitor(agent);
    await heartbeat.tick();
    mode = "unhealthy";
    await heartbeat.tick();
    await heartbeat.tick();
    expect(rows.get(ID)?.status).toBe("offline");
  });

  test("a joined pending server goes online at its first health check; one not joined is never called", async () => {
    let calls = 0;
    const agent = createFakeAgent();
    agent.health = async () => {
      calls += 1;
      return { ok: true, runtime: "docker" };
    };
    const pending = monitor(agent, { status: "pending" });
    await pending.heartbeat.check(ID);
    await Bun.sleep(0);
    expect(pending.rows.get(ID)?.status).toBe("online");
    expect(pending.online).toHaveLength(1);

    const fresh = monitor(agent, { status: "pending", endpoint: undefined, certificateFingerprint: undefined });
    await fresh.heartbeat.tick();
    expect(fresh.rows.get(ID)?.status).toBe("pending");
    expect(calls).toBe(1);
  });

  test("start and stop schedule ticks without overlapping them", async () => {
    let calls = 0;
    const agent = createFakeAgent();
    agent.health = async () => {
      calls += 1;
      return { ok: true, runtime: "docker" };
    };
    const { repository } = memoryServers();
    const heartbeat = createHeartbeatMonitor({
      servers: repository,
      agents: { agentOf: () => agent, remember: () => undefined, forget: () => undefined },
      intervalMs: 10,
      log: () => undefined,
    });
    heartbeat.start();
    await Bun.sleep(60);
    await heartbeat.stop();
    const after = calls;
    expect(after).toBeGreaterThan(1);
    await Bun.sleep(30);
    expect(calls).toBe(after);
  });
});

describe("certificate renewal", () => {
  function renewal(install: RemoteAgentConnection["installCertificate"]) {
    const { rows, repository } = memoryServers({
      certificateExpiresAt: new Date(Date.now() + 5 * 86_400_000),
    });
    const ca = createFakeCertificateAuthority();
    const remote = {
      ...createFakeAgent(),
      createCertificateCsr: async () => ({
        csrPem: "-----BEGIN CERTIFICATE REQUEST-----\nx\n-----END CERTIFICATE REQUEST-----\n",
      }),
      installCertificate: install,
      close: () => undefined,
    } satisfies RemoteAgentConnection;
    const job = createCertificateRenewal({
      repositories: { servers: repository as ServerRepository },
      agents: { remoteOf: () => remote, remember: () => undefined },
      ca,
      log: () => undefined,
    });
    return { rows, ca, job };
  }

  test("signs the CSR for the agent subject and endpoint host, then pins the new fingerprint", async () => {
    const { rows, ca, job } = renewal(async (pem: string) => ({
      fingerprint: new Bun.CryptoHasher("sha256").update(pem).digest("hex"),
      notAfter: "2027-03-25T00:00:00.000Z",
    }));
    expect((await job.renewDue()).map(server => server.id)).toEqual([ID]);
    expect(ca.issued).toEqual([{ subject: "agent:node-2", sans: ["10.0.0.2"], days: 90 }]);
    expect(rows.get(ID)?.certificateFingerprint).not.toBe("a".repeat(64));
    expect(rows.get(ID)?.certificateExpiresAt).toEqual(new Date("2027-03-25T00:00:00.000Z"));
  });

  test("the pin is what the agent installed, since that is what it serves from now on", async () => {
    const { rows, job } = renewal(async () => ({ fingerprint: "f".repeat(64), notAfter: "2027-03-25T00:00:00.000Z" }));
    expect((await job.renewDue()).map(server => server.id)).toEqual([ID]);
    expect(rows.get(ID)?.certificateFingerprint).toBe("f".repeat(64));
  });

  test("a failed installation keeps the old pin", async () => {
    const { rows, job } = renewal(async () => {
      throw new Error("agent unreachable");
    });
    expect(await job.renewDue()).toEqual([]);
    expect(rows.get(ID)?.certificateFingerprint).toBe("a".repeat(64));
  });
});
