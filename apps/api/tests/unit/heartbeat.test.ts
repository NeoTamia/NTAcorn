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

  test("the certificate expiry an agent reports is never stored (L6)", async () => {
    const agent = createFakeAgent();
    agent.health = async () => ({ ok: true, runtime: "docker", certificateExpiresAt: "2099-01-01T00:00:00.000Z" });
    const pinned = new Date(Date.now() + 10 * 86_400_000);
    const { rows, heartbeat } = monitor(agent, { certificateExpiresAt: pinned });
    await heartbeat.tick();
    expect(rows.get(ID)?.lastSeenAt).toBeInstanceOf(Date);
    expect(rows.get(ID)?.certificateExpiresAt).toEqual(pinned);
  });

  test("a refused port, a TLS failure, a bad answer and a timeout read the same (L5)", async () => {
    // Whoever holds the join token chooses the endpoint: the heartbeat must not tell open ports apart.
    const failures: (() => Promise<never>)[] = [
      async () => {
        throw new AcornError("AGENT_UNREACHABLE", "The agent could not be reached", { networkCode: "ECONNREFUSED" });
      },
      async () => {
        throw new AcornError("AGENT_REJECTED", "TLS handshake failed: wrong version number");
      },
      async () => {
        throw new AcornError("AGENT_REJECTED", "The agent sent an invalid health answer");
      },
      async () => {
        throw new TypeError("fetch failed");
      },
      () => untilAborted(new AbortController().signal),
    ];
    const seen: string[] = [];
    for (const failure of failures) {
      const agent = createFakeAgent();
      agent.health = failure;
      const { repository } = memoryServers();
      const lines: object[] = [];
      const heartbeat = createHeartbeatMonitor({
        servers: repository,
        agents: { agentOf: () => agent, remember: () => undefined, forget: () => undefined },
        timeoutMs: 20,
        log: (_level, event, fields) => {
          if (event === "server.heartbeat_missed") lines.push(fields ?? {});
        },
      });
      // oxlint-disable-next-line no-await-in-loop -- one monitor per failure, in turn
      await heartbeat.tick();
      expect(lines).toHaveLength(1);
      seen.push(JSON.stringify(lines[0]));
    }
    expect(new Set(seen).size).toBe(1);
    expect(JSON.parse(seen[0] ?? "{}")).toEqual({
      serverId: ID,
      missed: 1,
      errorType: "AcornError",
      errorCode: "AGENT_UNREACHABLE",
    });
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
  });

  test("the stored expiry is the signed certificate's, never the one the agent reports (L6)", async () => {
    let installed = "";
    const { rows, ca, job } = renewal(async (pem: string) => {
      installed = pem;
      return {
        fingerprint: new Bun.CryptoHasher("sha256").update(pem).digest("hex"),
        notAfter: "2099-01-01T00:00:00.000Z",
      };
    });
    expect(await job.renewDue()).toHaveLength(1);
    expect(rows.get(ID)?.certificateExpiresAt).toEqual(ca.notAfter(installed));
    expect(rows.get(ID)?.certificateExpiresAt?.getTime()).toBeLessThan(Date.now() + 91 * 86_400_000);
  });

  test("an expiry no certificate of the CA can have is renewed at once (L6)", async () => {
    const { rows, job } = renewal(async (pem: string) => ({
      fingerprint: new Bun.CryptoHasher("sha256").update(pem).digest("hex"),
      notAfter: "2099-01-01T00:00:00.000Z",
    }));
    // An agent reported this before lot J8; the CA signs for 90 days at most.
    const row = rows.get(ID);
    if (row) rows.set(ID, { ...row, certificateExpiresAt: new Date("2099-01-01T00:00:00.000Z") });
    expect((await job.renewDue()).map(server => server.id)).toEqual([ID]);
    expect(rows.get(ID)?.certificateExpiresAt?.getTime()).toBeLessThan(Date.now() + 91 * 86_400_000);
  });

  test("the pin is the certificate the CA signed: another reported fingerprint keeps the old pin (L4)", async () => {
    const { rows, job } = renewal(async () => ({ fingerprint: "f".repeat(64), notAfter: "2027-03-25T00:00:00.000Z" }));
    expect(await job.renewDue()).toEqual([]);
    expect(rows.get(ID)?.certificateFingerprint).toBe("a".repeat(64));
  });

  test("a failed installation keeps the old pin", async () => {
    const { rows, job } = renewal(async () => {
      throw new Error("agent unreachable");
    });
    expect(await job.renewDue()).toEqual([]);
    expect(rows.get(ID)?.certificateFingerprint).toBe("a".repeat(64));
  });
});
