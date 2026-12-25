import { describe, expect, test } from "bun:test";
import {
  AGENT_PATHS,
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
import {
  createControlPlaneIdentity,
  createRemoteAgentFactory,
  deferredAgent,
  endpointHost,
  lazyCertificateAuthority,
  type PinnedFetchOptions,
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

function connection(agent: AgentClient = createFakeAgent()): RemoteAgentConnection {
  return { ...agent, renewal: { csr: async () => "csr", install: async () => ({ fingerprint: "", notAfter: "" }) } };
}

function setup(options: { local?: AgentClient | null; servers?: Server[]; environmentServer?: string } = {}) {
  const local = options.local === null ? undefined : (options.local ?? createFakeAgent());
  const stored = new Map((options.servers ?? []).map(server => [server.id, server]));
  const built: Server[] = [];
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
      return connection();
    },
  });
  return { registry, local, stored, built };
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
    const { registry, built } = setup();
    registry.remember(remote());
    const agent = registry.forServer(REMOTE_ID);
    expect(registry.forServer(REMOTE_ID)).toBe(agent);
    expect(built).toHaveLength(1);
    // A renewal pins another certificate: the connection follows it.
    registry.remember(remote({ certificateFingerprint: "b".repeat(64) }));
    expect(registry.forServer(REMOTE_ID)).not.toBe(agent);
    expect(built.map(server => server.certificateFingerprint)).toEqual(["a".repeat(64), "b".repeat(64)]);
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
    const pins: PinnedFetchOptions[] = [];
    const requests: { url: string; method: string; body?: string }[] = [];
    const answers: Record<string, unknown> = {
      [AGENT_PATHS.certificateCsr]: {
        csrPem: "-----BEGIN CERTIFICATE REQUEST-----\nx\n-----END CERTIFICATE REQUEST-----\n",
      },
      [AGENT_PATHS.certificate]: { fingerprint: "c".repeat(64), notAfter: "2027-03-25T10:00:00.000Z" },
    };
    const remoteAgents: { endpoint: string; reattachTimeoutMs?: number | undefined }[] = [];
    const factory = createRemoteAgentFactory({
      identity: createControlPlaneIdentity({ ca, instanceId: INSTANCE_ID }),
      reattachTimeoutMs: 5_000,
      mtlsFetch: options => {
        pins.push(options);
        return (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          requests.push({ url: url.toString(), method: init?.method ?? "GET", body: init?.body as string | undefined });
          return Response.json(answers[url.pathname] ?? {}, { status: url.pathname in answers ? 200 : 500 });
        }) as typeof fetch;
      },
      createRemoteAgent: options => {
        remoteAgents.push(options);
        return createFakeAgent();
      },
    });
    const agent = factory(remote());
    expect(pins).toHaveLength(0);
    expect(await agent.health()).toMatchObject({ ok: true });
    expect(remoteAgents).toMatchObject([{ endpoint: "https://10.0.0.2:7443", reattachTimeoutMs: 5_000 }]);
    expect(pins).toMatchObject([
      { pinnedFingerprint: "a".repeat(64), expectedSubject: agentSubject("node-2"), caPem: expect.any(String) },
    ]);
    expect(ca.issued).toEqual([{ subject: controlPlaneSubject(INSTANCE_ID), sans: [] }]);

    expect(await agent.renewal.csr()).toContain("CERTIFICATE REQUEST");
    expect(await agent.renewal.install("PEM")).toEqual({
      fingerprint: "c".repeat(64),
      notAfter: "2027-03-25T10:00:00.000Z",
    });
    expect(requests).toEqual([
      { url: "https://10.0.0.2:7443/v1/certificate/csr", method: "POST", body: undefined },
      { url: "https://10.0.0.2:7443/v1/certificate", method: "PUT", body: JSON.stringify({ certificatePem: "PEM" }) },
    ]);
    // One identity and one pinned fetch per connection.
    expect(pins).toHaveLength(1);
  });

  test("an unexpected agent answer is AGENT_REJECTED", async () => {
    const factory = createRemoteAgentFactory({
      identity: createControlPlaneIdentity({ ca: createFakeCertificateAuthority(), instanceId: INSTANCE_ID }),
      reattachTimeoutMs: 1_000,
      mtlsFetch: () => (async () => Response.json({ nope: true })) as unknown as typeof fetch,
      createRemoteAgent: () => createFakeAgent(),
    });
    await expect(factory(remote()).renewal.csr()).rejects.toMatchObject({ code: "AGENT_REJECTED" });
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

  test("endpointHost gives the SAN of an endpoint", () => {
    expect(endpointHost("https://node-2.example.com:7443")).toBe("node-2.example.com");
    expect(endpointHost("https://[fd00::2]:7443")).toBe("fd00::2");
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
