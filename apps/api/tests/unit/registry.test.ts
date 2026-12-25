import { describe, expect, test } from "bun:test";
import {
  LOCAL_SERVER_ID,
  agentSubject,
  controlPlaneSubject,
  type AgentClient,
  type Server,
} from "@neotamia/ntacorn-contracts";
import {
  createFakeAgent,
  createFakeCertificateAuthority,
  createFakeRuntime,
  createMemoryDeploymentStore,
  createFakeContextPort,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { bootstrap } from "@/bootstrap";
import { createAgentRegistry, type RemoteAgentConnection } from "@/agent/registry";
import type { RemoteAgentOptions } from "@neotamia/ntacorn-agent-client";
import type { MtlsFetch, MtlsFetchOptions } from "@neotamia/ntacorn-transport-mtls";
import {
  createControlPlaneIdentity,
  createRemoteAgentFactory,
  deferredAgent,
  lazyCertificateAuthority,
} from "@/agent/remote";
import { createLocalAgent } from "@/agent/local";

const REMOTE_ID = "0194d2f0-0000-7000-8000-0000000000aa";
const INSTANCE_ID = testIds().instanceId;
const ENVIRONMENT_ID = "0194d2f0-0000-7000-8000-0000000000e1";

function remote(patch: Partial<Server> = {}): Server {
  return {
    id: REMOTE_ID,
    slug: "node-2",
    name: "Node 2",
    kind: "remote",
    status: "online",
    endpoint: "https://10.0.0.2:7443",
    certificateFingerprint: "a".repeat(64),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...patch,
  };
}

function connection(agent: AgentClient = createFakeAgent(), closed: string[] = []): RemoteAgentConnection {
  return {
    ...agent,
    createCertificateCsr: async () => ({ csrPem: "csr" }),
    installCertificate: async () => ({ fingerprint: "", notAfter: "" }),
    close: () => closed.push("closed"),
  };
}

function setup(options: { local?: AgentClient | null; servers?: Server[]; environmentServer?: string } = {}) {
  const local = options.local === null ? undefined : (options.local ?? createFakeAgent());
  const stored = new Map((options.servers ?? []).map(server => [server.id, server]));
  const built: Server[] = [];
  const closed: string[] = [];
  const registry = createAgentRegistry({
    local,
    directory: {
      servers: { get: async id => stored.get(id) ?? null },
      environments: {
        findById: async id =>
          id === ENVIRONMENT_ID ? ({ id, serverId: options.environmentServer ?? LOCAL_SERVER_ID } as never) : null,
      },
    },
    createRemote: server => {
      built.push(server);
      return connection(createFakeAgent(), closed);
    },
  });
  return { registry, local, stored, built, closed };
}

const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

describe("AgentRegistry (M2)", () => {
  test("the local server is the LocalAgent, unless ACORN_LOCAL_AGENT=false disables it", () => {
    const { registry, local } = setup();
    expect(registry.forServer(LOCAL_SERVER_ID)).toBe(local as AgentClient);
    expect(code(() => setup({ local: null }).registry.forServer(LOCAL_SERVER_ID))).toBe("AGENT_UNREACHABLE");
  });

  test("an online remote server gets its RemoteAgent, built once per endpoint and pinned fingerprint", () => {
    const { registry, built, closed } = setup();
    registry.remember(remote());
    const agent = registry.forServer(REMOTE_ID);
    expect(registry.forServer(REMOTE_ID)).toBe(agent);
    expect(built).toHaveLength(1);
    // A renewal pins another certificate: the connection follows it.
    registry.remember(remote({ certificateFingerprint: "b".repeat(64) }));
    expect(registry.forServer(REMOTE_ID)).not.toBe(agent);
    expect(built.map(server => server.certificateFingerprint)).toEqual(["a".repeat(64), "b".repeat(64)]);
    // The connection pinned to the old certificate is closed; so is the last one when the server goes.
    expect(closed).toHaveLength(1);
    registry.forget(REMOTE_ID);
    expect(closed).toHaveLength(2);
  });

  test("I24: a server that is not online fails at once with AGENT_UNREACHABLE; an unknown one is not found", () => {
    const { registry, built } = setup();
    for (const status of ["offline", "pending", "removing"] as const) {
      registry.remember(remote({ status }));
      expect(code(() => registry.forServer(REMOTE_ID))).toBe("AGENT_UNREACHABLE");
    }
    registry.remember(remote({ endpoint: undefined, certificateFingerprint: undefined }));
    expect(code(() => registry.forServer(REMOTE_ID))).toBe("AGENT_UNREACHABLE");
    expect(built).toHaveLength(0);
    expect(code(() => registry.forServer(Bun.randomUUIDv7()))).toBe("SERVER_NOT_FOUND");
    registry.forget(REMOTE_ID);
    expect(code(() => registry.forServer(REMOTE_ID))).toBe("SERVER_NOT_FOUND");
  });

  test("forEnvironment reads the environment's server again, so it sees the last heartbeat", async () => {
    const { registry, stored } = setup({ servers: [remote()], environmentServer: REMOTE_ID });
    registry.remember(remote({ status: "offline" }));
    expect(await registry.forEnvironment(ENVIRONMENT_ID)).toBeDefined();
    stored.set(REMOTE_ID, remote({ status: "offline" }));
    await expect(registry.forEnvironment(ENVIRONMENT_ID)).rejects.toMatchObject({ code: "AGENT_UNREACHABLE" });
    await expect(registry.forEnvironment(Bun.randomUUIDv7())).rejects.toMatchObject({ code: "ENVIRONMENT_NOT_FOUND" });
  });

  test("agentOf ignores the status (heartbeat), and is null without an agent", () => {
    const { registry } = setup({ local: null });
    expect(registry.agentOf(remote({ status: "offline" }))).not.toBeNull();
    expect(registry.agentOf(remote({ certificateFingerprint: undefined }))).toBeNull();
    expect(registry.agentOf({ ...remote(), id: LOCAL_SERVER_ID, kind: "local" })).toBeNull();
  });
});

describe("remote agents", () => {
  test("deferredAgent waits for its agent and retries a failed load", async () => {
    let attempts = 0;
    const fake = createFakeAgent();
    const agent = deferredAgent(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("not implemented");
      return fake;
    });
    await expect(agent.health()).rejects.toThrow("not implemented");
    expect(await agent.health()).toEqual({ ok: true, runtime: "docker" });
    expect(await agent.probeCertificates(["a.example.com"])).toMatchObject([{ host: "a.example.com" }]);
    expect(attempts).toBe(2);
  });

  test("the factory pins the server certificate and presents the control plane identity (I23)", async () => {
    const ca = createFakeCertificateAuthority();
    const pins: MtlsFetchOptions[] = [];
    let fetchesClosed = 0;
    const remoteAgents: RemoteAgentOptions[] = [];
    const installed: string[] = [];
    const factory = createRemoteAgentFactory({
      identity: createControlPlaneIdentity({ ca, instanceId: INSTANCE_ID }),
      reattachTimeoutMs: 5_000,
      mtlsFetch: options => {
        pins.push(options);
        return Object.assign(async () => new Response(null, { status: 500 }), {
          close: () => {
            fetchesClosed += 1;
          },
        }) as unknown as MtlsFetch;
      },
      createRemoteAgent: options => {
        remoteAgents.push(options);
        return {
          ...createFakeAgent(),
          status: async () => ({ state: "running", services: [] }),
          createCertificateCsr: async () => ({ csrPem: "csr" }),
          installCertificate: async (pem: string) => {
            installed.push(pem);
            return { fingerprint: "c".repeat(64), notAfter: "2027-03-25T10:00:00.000Z" };
          },
        };
      },
    });
    const agent = factory(remote());
    expect(pins).toHaveLength(0);
    expect(await agent.health()).toMatchObject({ ok: true });
    expect(remoteAgents).toMatchObject([
      { endpoint: "https://10.0.0.2:7443", serverId: REMOTE_ID, reattachTimeoutMs: 5_000 },
    ]);
    expect(pins).toMatchObject([
      { pinnedFingerprint: "a".repeat(64), expectedSubject: agentSubject("node-2"), caPem: expect.any(String) },
    ]);
    expect(ca.issued).toEqual([{ subject: controlPlaneSubject(INSTANCE_ID), sans: [] }]);

    expect(await agent.createCertificateCsr()).toEqual({ csrPem: "csr" });
    expect(await agent.installCertificate("PEM")).toEqual({
      fingerprint: "c".repeat(64),
      notAfter: "2027-03-25T10:00:00.000Z",
    });
    expect(installed).toEqual(["PEM"]);
    // One identity, one pinned fetch and one RemoteAgent per connection; close releases the fetch.
    expect(pins).toHaveLength(1);
    expect(remoteAgents).toHaveLength(1);
    agent.close();
    expect(fetchesClosed).toBe(1);
  });

  test("a server that has not joined gets no connection", () => {
    const factory = createRemoteAgentFactory({
      identity: createControlPlaneIdentity({ ca: createFakeCertificateAuthority(), instanceId: INSTANCE_ID }),
      reattachTimeoutMs: 1_000,
      mtlsFetch: () => {
        throw new Error("unused");
      },
      createRemoteAgent: () => {
        throw new Error("unused");
      },
    });
    expect(code(() => factory(remote({ certificateFingerprint: undefined })))).toBe("AGENT_UNREACHABLE");
  });

  test("the control plane identity is issued once, again after its maximum age, and after a failure", async () => {
    const ca = createFakeCertificateAuthority();
    let now = 0;
    let fail = true;
    const issueClient = ca.issueClient.bind(ca);
    ca.issueClient = async subject => {
      if (fail) {
        fail = false;
        throw new Error("openssl failed");
      }
      return issueClient(subject);
    };
    const identity = createControlPlaneIdentity({ ca, instanceId: INSTANCE_ID, maxAgeMs: 1_000, now: () => now });
    await expect(identity.get()).rejects.toThrow("openssl failed");
    const first = await identity.get();
    expect(await identity.get()).toBe(first);
    now = 2_000;
    expect((await identity.get()).certificatePem).not.toBe(first.certificatePem);
  });

  test("the certificate authority is only created when first used", async () => {
    let created = 0;
    const ca = lazyCertificateAuthority(() => {
      created += 1;
      return createFakeCertificateAuthority();
    });
    expect(created).toBe(0);
    await ca.ensure();
    ca.fingerprint("x");
    expect(created).toBe(1);
  });
});

describe("bootstrap (M2)", () => {
  const options = {
    instanceId: INSTANCE_ID,
    stateDir: "/tmp/acorn-test",
    store: createMemoryDeploymentStore(),
    context: createFakeContextPort(),
  };

  test("serves the local server with the LocalAgent and touches neither the CA nor lot L's stubs", () => {
    const platform = bootstrap(options);
    expect(platform.agents.forServer(LOCAL_SERVER_ID)).toBe(platform.agent);
  });

  test("ACORN_LOCAL_AGENT=false keeps the LocalAgent out of the registry", () => {
    const platform = bootstrap({ ...options, localAgent: false });
    expect(code(() => platform.agents.forServer(LOCAL_SERVER_ID))).toBe("AGENT_UNREACHABLE");
  });

  test("a remote server reaches lot L's client through the injected factory", async () => {
    const fake = createFakeAgent();
    const platform = bootstrap({ ...options, createRemote: () => connection(fake) });
    platform.agents.remember(remote());
    expect(await platform.agents.forServer(REMOTE_ID).health()).toEqual(await fake.health());
    expect(createLocalAgent(createFakeRuntime())).toBeDefined();
  });
});

describe("local certificate probes (lot K's prober)", () => {
  test("the LocalAgent probes the edge at ACORN_EDGE_PROBE_ADDRESS: an edge that is not there is failed", async () => {
    const platform = bootstrap({
      instanceId: INSTANCE_ID,
      stateDir: "/tmp/acorn-test",
      store: createMemoryDeploymentStore(),
      context: createFakeContextPort(),
      // A loopback port nothing listens on (lot M's range).
      edgeProbeAddress: { host: "127.0.0.1", port: 18549 },
    });
    expect(await platform.agent.probeCertificates(["web.ntacorn.localhost"])).toMatchObject([
      { host: "web.ntacorn.localhost", state: "failed" },
    ]);
  });
});
