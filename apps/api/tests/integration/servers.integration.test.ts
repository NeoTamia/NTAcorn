import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  LEAF_CERTIFICATE_DAYS,
  LOCAL_SERVER_ID,
  agentSubject,
  controlPlaneSubject,
  type DeploymentStatus,
} from "@neotamia/ntacorn-contracts";
import { domainAttachments, serverJoinTokens, servers } from "@neotamia/ntacorn-database";
import { fakeCsrPem } from "@neotamia/ntacorn-test-utils";
import { eq, sql } from "drizzle-orm";
import { createCertificatePoller } from "@/agent/certificates";
import { createApp } from "@/app";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { WHOAMI, createHarness, seed, slug, until, type Harness } from "./harness";

// Multi-server control plane (spec M2 2, 4.3, lot M) on PostgreSQL and Redis: the server routes, the
// agent join (I22), the heartbeat (2.2), I20, I21 and I24, the certificate probes (NTA-84) and the
// agent certificate renewal. Remote agents are fakes behind the real AgentRegistry.

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await h.worker.start();
});
afterAll(async () => {
  await h.close();
});

/** POST /agents/join, as an agent sends it: no administrator token. */
async function join(token: string, endpoint = "https://10.0.0.2:7443", csrPem = fakeCsrPem("agent:joining")) {
  const app = createApp({
    corsOrigins: [],
    isDatabaseReady: async () => true,
    authenticator: createStaticTokenAuthenticator(undefined),
    controlPlane: h.controlPlane,
  });
  const response = await app.handle(
    new Request("http://localhost/api/v1/agents/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, csrPem, endpoint, agentVersion: "0.1.0" }),
    })
  );
  return { status: response.status, body: await response.json() };
}

async function createServer(body: object = {}) {
  const created = await h.api("POST", "/servers", { slug: slug("node"), name: "Node", ...body });
  if (created.status !== 201) throw new Error(`Server creation failed: ${JSON.stringify(created.body)}`);
  return created.body as { server: { id: string; slug: string }; joinToken: string; joinCommand: string };
}

/** A remote server that joined and answered its first heartbeat. */
async function onlineServer(body: object = {}) {
  const { server, joinToken } = await createServer(body);
  expect((await join(joinToken)).status).toBe(200);
  await h.supervisor.heartbeat.check(server.id);
  await h.supervisor.idle();
  const current = await h.api("GET", `/servers/${server.id}`);
  expect(current.body.status).toBe("online");
  return current.body as { id: string; slug: string; certificateFingerprint: string };
}

/** A project with one environment on `serverId` and an exposed whoami in it. */
async function remoteEnvironment(serverId: string) {
  const { project } = await seed(h);
  const environment = await h.api("POST", `/projects/${project.id}/environments`, {
    slug: "staging",
    name: "Staging",
    serverId,
  });
  expect(environment).toMatchObject({ status: 201, body: { serverId } });
  const resource = await h.api("POST", `/environments/${environment.body.id}/resources`, {
    slug: "web",
    name: "Web",
    spec: WHOAMI,
  });
  expect(resource.status).toBe(201);
  return { project, environment: environment.body, resource: resource.body };
}

const statusOf = async (deploymentId: string) =>
  (await h.api("GET", `/deployments/${deploymentId}`)).body.status as DeploymentStatus;
async function deployed(resourceId: string, status: DeploymentStatus) {
  const queued = await h.api("POST", `/resources/${resourceId}/deployments`, { trigger: "cli" });
  expect(queued.status).toBe(202);
  await until(async () => (await statusOf(queued.body.id)) === status);
  return (await h.api("GET", `/deployments/${queued.body.id}`)).body;
}

describe("server routes", () => {
  test("creates a pending remote server with a join token returned once, and lists the local server first", async () => {
    const created = await createServer({ baseDomain: "node.example.test" });
    expect(created.server).toMatchObject({ kind: "remote", status: "pending", baseDomain: "node.example.test" });
    expect(created.joinToken).toHaveLength(43);
    expect(created.joinCommand).toContain(`ACORN_JOIN_TOKEN=${created.joinToken}`);
    expect(created.joinCommand).toContain("ACORN_CONTROL_PLANE_URL=https://acorn.example.test");
    const [row] = await h.database.db
      .select()
      .from(serverJoinTokens)
      .where(eq(serverJoinTokens.serverId, created.server.id));
    expect(row?.tokenHash).not.toBe(created.joinToken);

    const list = await h.api("GET", "/servers");
    expect(list.body.items[0]).toMatchObject({ id: LOCAL_SERVER_ID, kind: "local", status: "online" });
    expect(JSON.stringify(list.body)).not.toContain(created.joinToken);
    expect((await h.api("GET", `/servers/${created.server.id}`)).body).not.toHaveProperty("joinToken");
    expect(await h.api("POST", "/servers", { slug: created.server.slug, name: "Again" })).toMatchObject({
      status: 409,
      body: { code: "SLUG_TAKEN" },
    });
    expect(await h.api("POST", "/servers", { slug: "local", name: "Again" })).toMatchObject({ status: 409 });
  });

  test("updates the name and the base domain, null falling back to the instance one", async () => {
    const { server } = await createServer({ baseDomain: "node.example.test" });
    const renamed = await h.api("PATCH", `/servers/${server.id}`, { name: "Node B", baseDomain: null });
    expect(renamed).toMatchObject({ status: 200, body: { name: "Node B" } });
    expect(renamed.body).not.toHaveProperty("baseDomain");
    expect((await h.api("PATCH", `/servers/${Bun.randomUUIDv7()}`, { name: "x" })).body.code).toBe("SERVER_NOT_FOUND");
  });

  test("refuses to remove the local server and a server in use, removes an unused one", async () => {
    expect(await h.api("DELETE", `/servers/${LOCAL_SERVER_ID}`)).toMatchObject({
      status: 403,
      body: { code: "FORBIDDEN" },
    });
    const server = await onlineServer();
    const { environment } = await remoteEnvironment(server.id);
    expect(await h.api("DELETE", `/servers/${server.id}`)).toMatchObject({
      status: 409,
      body: { code: "SERVER_IN_USE" },
    });
    // Moved away (no deployment yet), the server can go; its tokens cascade.
    expect((await h.api("PATCH", `/environments/${environment.id}`, { serverId: LOCAL_SERVER_ID })).status).toBe(200);
    expect(await h.api("DELETE", `/servers/${server.id}`)).toMatchObject({ status: 202 });
    expect((await h.api("GET", `/servers/${server.id}`)).body.code).toBe("SERVER_NOT_FOUND");
    expect(await h.database.db.select().from(serverJoinTokens).where(eq(serverJoinTokens.serverId, server.id))).toEqual(
      []
    );
  });

  test("lists the environments of a server", async () => {
    const server = await onlineServer();
    const { environment } = await remoteEnvironment(server.id);
    expect(await h.api("GET", `/servers/${server.id}/environments`)).toMatchObject({
      status: 200,
      body: { items: [{ id: environment.id, serverId: server.id }] },
    });
    const local = await h.api("GET", `/servers/${LOCAL_SERVER_ID}/environments`);
    expect(local.body.items.every((entry: { serverId: string }) => entry.serverId === LOCAL_SERVER_ID)).toBe(true);
    expect(await h.api("GET", `/servers/${Bun.randomUUIDv7()}/environments`)).toMatchObject({
      status: 404,
      body: { code: "SERVER_NOT_FOUND" },
    });
  });
});

describe("agent join (I22, I23)", () => {
  test("a valid token joins once: the CSR is signed by the CA and the fingerprint pinned", async () => {
    const { server, joinToken } = await createServer();
    const joined = await join(joinToken, "https://node-2.example.test:7443/");
    expect(joined).toMatchObject({
      status: 200,
      body: {
        serverId: server.id,
        instanceId: h.instance.instanceId,
        caCertificatePem: expect.stringContaining("BEGIN CERTIFICATE"),
        controlPlaneSubject: controlPlaneSubject(h.instance.instanceId),
      },
    });
    expect(h.ca.issued.at(-1)).toEqual({
      subject: agentSubject(server.slug),
      sans: ["node-2.example.test"],
      days: LEAF_CERTIFICATE_DAYS,
    });
    const stored = (await h.api("GET", `/servers/${server.id}`)).body;
    expect(stored).toMatchObject({
      status: "pending",
      endpoint: "https://node-2.example.test:7443",
      certificateFingerprint: h.ca.fingerprint(joined.body.certificatePem),
      agentVersion: "0.1.0",
    });
    // The expiry of the certificate the CA signed, which schedules the renewal (L6).
    expect(new Date(stored.certificateExpiresAt)).toEqual(h.ca.notAfter(joined.body.certificatePem));

    expect(await join(joinToken)).toMatchObject({ status: 401, body: { code: "JOIN_TOKEN_INVALID" } });
    expect(await join("x".repeat(43))).toMatchObject({ status: 401, body: { code: "JOIN_TOKEN_INVALID" } });
  });

  test("an expired token and a token revoked by a rotation are refused", async () => {
    const { server, joinToken } = await createServer();
    await h.database.db
      .update(serverJoinTokens)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(serverJoinTokens.serverId, server.id));
    expect(await join(joinToken)).toMatchObject({ status: 401, body: { code: "JOIN_TOKEN_INVALID" } });

    const first = await h.api("POST", `/servers/${server.id}/join-token`);
    const second = await h.api("POST", `/servers/${server.id}/join-token`);
    expect(first.status).toBe(201);
    expect(second.body.joinCommand).toContain(second.body.joinToken);
    expect((await join(first.body.joinToken)).status).toBe(401);
    expect((await join(second.body.joinToken)).status).toBe(200);
    expect(await h.api("POST", `/servers/${LOCAL_SERVER_ID}/join-token`)).toMatchObject({ status: 403 });
  });

  test("a declared endpoint host is the only one the token may join from; none keeps any host (L5)", async () => {
    const { server, joinToken, joinCommand } = await createServer({ expectedEndpointHost: "Node-3.Example.Test" });
    expect(joinCommand).toContain("ACORN_AGENT_ENDPOINT=https://node-3.example.test:7443");
    expect((await h.api("GET", `/servers/${server.id}`)).body.expectedEndpointHost).toBe("node-3.example.test");
    // Another host is refused before the token is spent, and nothing is signed or pinned.
    const issued = h.ca.issued.length;
    const elsewhere = await join(joinToken, "https://127.0.0.1:5432");
    expect(elsewhere).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    expect(h.ca.issued).toHaveLength(issued);
    expect((await h.api("GET", `/servers/${server.id}`)).body.endpoint).toBeUndefined();
    expect((await join(joinToken, "https://NODE-3.example.test:7443/")).status).toBe(200);

    // An IPv6 host, normalized as the CA writes it; PATCH replaces the host, null accepts any.
    const v6 = await createServer({ expectedEndpointHost: "[2001:DB8::0:1]" });
    expect(v6.joinCommand).toContain("ACORN_AGENT_ENDPOINT=https://[2001:db8::1]:7443");
    expect((await join(v6.joinToken, "https://[2001:db8:0::1]:7443")).status).toBe(200);
    const patched = await createServer({ expectedEndpointHost: "10.0.0.7" });
    const moved = await h.api("PATCH", `/servers/${patched.server.id}`, { expectedEndpointHost: "10.0.0.8" });
    expect(moved.body.expectedEndpointHost).toBe("10.0.0.8");
    expect((await join(patched.joinToken, "https://10.0.0.7:7443")).status).toBe(422);
    const cleared = await h.api("PATCH", `/servers/${patched.server.id}`, { expectedEndpointHost: null });
    expect(cleared.body.expectedEndpointHost).toBeUndefined();
    expect((await join(patched.joinToken, "https://10.0.0.7:7443")).status).toBe(200);

    // A server created without one, as before, joins from any host.
    const open = await createServer();
    expect(open.joinCommand).toContain("ACORN_AGENT_ENDPOINT=https://<node-address>:7443");
    expect((await join(open.joinToken, "https://10.0.0.42:7443")).status).toBe(200);
  });

  test("the join command pins the instance CA, which any agent may read first (NTA-112)", async () => {
    const { caCertificatePem } = await h.ca.ensure();
    const fingerprint = h.ca.fingerprint(caCertificatePem);
    const { server, joinCommand } = await createServer();
    expect(joinCommand).toContain(`ACORN_CA_FINGERPRINT=${fingerprint} `);
    const rotated = await h.api("POST", `/servers/${server.id}/join-token`);
    expect(rotated.body.joinCommand).toContain(`ACORN_CA_FINGERPRINT=${fingerprint} `);
    // No token: the agent reads it before sending its own.
    const app = createApp({
      corsOrigins: [],
      isDatabaseReady: async () => true,
      authenticator: createStaticTokenAuthenticator(undefined),
      controlPlane: h.controlPlane,
    });
    const answer = await app.handle(new Request("http://localhost/api/v1/agents/ca"));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ caCertificatePem });
  });

  test("a CSR the CA refuses leaves the token usable: only a successful join spends it", async () => {
    const { joinToken } = await createServer();
    const refused = await join(
      joinToken,
      "https://10.0.0.2:7443",
      "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n"
    );
    expect(refused).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    expect((await join(joinToken)).status).toBe(200);
  });

  test("a joined server that lost its state joins again with a new token, and its pin is replaced", async () => {
    const server = await onlineServer();
    const rotated = await h.api("POST", `/servers/${server.id}/join-token`);
    const again = await join(rotated.body.joinToken, "https://10.0.0.9:7443");
    expect(again.status).toBe(200);
    const stored = (await h.api("GET", `/servers/${server.id}`)).body;
    expect(stored).toMatchObject({ status: "online", endpoint: "https://10.0.0.9:7443" });
    expect(stored.certificateFingerprint).toBe(h.ca.fingerprint(again.body.certificatePem));
    expect(stored.certificateFingerprint).not.toBe(server.certificateFingerprint);
    // The next call to the agent uses a connection pinned to the new certificate.
    h.agents.forServer(server.id);
    expect(h.remoteAgent(server.id).connections.at(-1)).toMatchObject({
      endpoint: "https://10.0.0.9:7443",
      certificateFingerprint: stored.certificateFingerprint,
    });
  });

  test("20 concurrent joins with one token: exactly one succeeds", async () => {
    const { joinToken } = await createServer();
    const results = await Promise.all(Array.from({ length: 20 }, () => join(joinToken)));
    expect(results.filter(result => result.status === 200)).toHaveLength(1);
    expect(results.filter(result => result.status === 401)).toHaveLength(19);
  });

  test("20 servers joining at once all succeed, each with its own identity", async () => {
    const created = await Promise.all(Array.from({ length: 20 }, () => createServer()));
    const results = await Promise.all(
      created.map((entry, index) => join(entry.joinToken, `https://10.0.1.${index + 1}:7443`))
    );
    expect(results.map(result => result.status)).toEqual(Array.from({ length: 20 }, () => 200));
    const rows = await h.database.db.select().from(servers);
    const fingerprints = rows.filter(row => created.some(entry => entry.server.id === row.id));
    expect(new Set(fingerprints.map(row => row.certificateFingerprint)).size).toBe(20);
  });

  test("after its join, the first health check turns the server online and reconciles it", async () => {
    const { server, joinToken } = await createServer();
    expect((await join(joinToken)).status).toBe(200);
    // supervisor.joined schedules the check: no heartbeat tick is needed.
    await until(async () => (await h.api("GET", `/servers/${server.id}`)).body.status === "online");
    await h.supervisor.idle();
    const remote = h.remoteAgent(server.id);
    expect(remote.reconciled).toEqual([
      { instanceId: h.instance.instanceId, deployments: [], networks: [], serverId: server.id, partial: true },
    ]);
    expect((await h.api("GET", `/servers/${server.id}`)).body).toMatchObject({
      agentVersion: "0.1.0-test",
      dockerVersion: "29.0.0",
      lastSeenAt: expect.any(String),
    });
  });
});

describe("heartbeat and I24", () => {
  test("an agent that goes down turns offline after 3 missed heartbeats, deployments fail at once, then it comes back", async () => {
    const server = await onlineServer();
    const { resource } = await remoteEnvironment(server.id);
    const remote = h.remoteAgent(server.id);
    expect((await deployed(resource.id, "active")).status).toBe("active");
    expect(remote.deployed).toHaveLength(1);
    expect(h.agent.deployed.some(spec => spec.resource.id === resource.id)).toBe(false);

    remote.down = true;
    await h.supervisor.heartbeat.tick();
    await h.supervisor.heartbeat.tick();
    expect((await h.api("GET", `/servers/${server.id}`)).body.status).toBe("online");
    await h.supervisor.heartbeat.tick();
    expect((await h.api("GET", `/servers/${server.id}`)).body.status).toBe("offline");

    const failed = await deployed(resource.id, "failed");
    expect(failed.error).toMatchObject({ code: "AGENT_UNREACHABLE" });
    expect(remote.deployed).toHaveLength(1);
    expect(await h.api("POST", `/resources/${resource.id}/restart`)).toMatchObject({
      status: 503,
      body: { code: "AGENT_UNREACHABLE" },
    });

    remote.down = false;
    const reconciles = remote.reconciled.length;
    await h.supervisor.heartbeat.tick();
    await h.supervisor.idle();
    expect((await h.api("GET", `/servers/${server.id}`)).body.status).toBe("online");
    expect(remote.reconciled).toHaveLength(reconciles + 1);
    expect(remote.reconciled.at(-1)).toMatchObject({ serverId: server.id, partial: true });
    expect(remote.reconciled.at(-1)?.deployments.map(spec => spec.resource.id)).toEqual([resource.id]);
    expect((await deployed(resource.id, "active")).status).toBe("active");
  });

  test("an agent answering for another server is refused", async () => {
    const server = await onlineServer();
    // The join schedules its own check (joinCheckDelayMs): once it has run, it cannot merge with
    // one of the ticks below (one heartbeat in flight per server) and leave a miss uncounted.
    await Bun.sleep(100);
    await h.supervisor.idle();
    const remote = h.remoteAgent(server.id);
    const health = remote.health.bind(remote);
    remote.health = async () => ({ ...(await health()), serverId: LOCAL_SERVER_ID });
    for (let beat = 0; beat < 3; beat += 1) await h.supervisor.heartbeat.tick();
    expect((await h.api("GET", `/servers/${server.id}`)).body.status).toBe("offline");
  });
});

describe("I20 and I21", () => {
  test("I20: an environment with an active deployment cannot change server", async () => {
    const server = await onlineServer();
    const { resource, environment } = await seed(h);
    await deployed(resource.id, "active");
    expect(await h.api("PATCH", `/environments/${environment.id}`, { serverId: server.id })).toMatchObject({
      status: 409,
      body: { code: "ENVIRONMENT_HAS_DEPLOYMENTS" },
    });
    expect((await h.api("GET", `/environments/${environment.id}`)).body.serverId).toBe(LOCAL_SERVER_ID);
  });

  test("I21: a project in network scope `project` keeps its environments on one server", async () => {
    const server = await onlineServer();
    const { project, environment } = await seed(h);
    const scoped = await h.api("PATCH", `/projects/${project.id}`, { defaults: { network: { scope: "project" } } });
    expect(scoped.status).toBe(200);
    expect(
      await h.api("POST", `/projects/${project.id}/environments`, { slug: "qa", name: "QA", serverId: server.id })
    ).toMatchObject({ status: 409, body: { code: "NETWORK_SCOPE_SPANS_SERVERS" } });
    const qa = await h.api("POST", `/projects/${project.id}/environments`, { slug: "qa", name: "QA" });
    expect(qa.status).toBe(201);
    expect(await h.api("PATCH", `/environments/${qa.body.id}`, { serverId: server.id })).toMatchObject({
      status: 409,
      body: { code: "NETWORK_SCOPE_SPANS_SERVERS" },
    });

    // In scope `environment` the move is allowed; going back to scope `project` is then refused.
    expect((await h.api("PATCH", `/projects/${project.id}`, { defaults: {} })).status).toBe(200);
    expect((await h.api("PATCH", `/environments/${qa.body.id}`, { serverId: server.id })).status).toBe(200);
    expect(
      await h.api("PATCH", `/projects/${project.id}`, { defaults: { network: { scope: "project" } } })
    ).toMatchObject({ status: 409, body: { code: "NETWORK_SCOPE_SPANS_SERVERS" } });
    expect(
      await h.api("PATCH", "/instance/settings", {
        defaults: { network: { scope: "project" }, tls: { strategy: "auto_http01" }, strategy: "recreate" },
      })
    ).toMatchObject({ status: 409, body: { code: "NETWORK_SCOPE_SPANS_SERVERS" } });
    expect(environment.serverId).toBe(LOCAL_SERVER_ID);
  });
});

describe("platform hostnames and deployment context (M2-F)", () => {
  test("the base domain of the environment's server names the platform domains, and follows a move", async () => {
    const server = await onlineServer({ baseDomain: "node.example.test" });
    const { environment, resource } = await remoteEnvironment(server.id);
    const domains = await h.api("GET", `/resources/${resource.id}/domains`);
    expect(domains.body.items[0].host).toEndWith(".node.example.test");
    const context = await h.context.load(resource.id);
    expect(context.server).toEqual({
      id: server.id,
      slug: server.slug,
      kind: "remote",
      baseDomain: "node.example.test",
    });

    expect((await h.api("PATCH", `/environments/${environment.id}`, { serverId: LOCAL_SERVER_ID })).status).toBe(200);
    const moved = await h.api("GET", `/resources/${resource.id}/domains`);
    expect(moved.body.items[0].host).toEndWith(".ntacorn.localhost");
    expect((await h.context.load(resource.id)).server).toEqual({ id: LOCAL_SERVER_ID, slug: "local", kind: "local" });
  });
});

describe("certificates (NTA-84)", () => {
  test("a probe is stored on the domain and publishes certificate.status_changed", async () => {
    const server = await onlineServer();
    const { resource } = await remoteEnvironment(server.id);
    await deployed(resource.id, "active");
    const host = (await h.api("GET", `/resources/${resource.id}/domains`)).body.items[0].host as string;
    const remote = h.remoteAgent(server.id);
    remote.certificates.set(host, {
      state: "active",
      issuer: "Caddy Local Authority",
      notAfter: "2027-01-01T00:00:00.000Z",
    });

    const current = await h.repositories.servers.get(server.id);
    if (!current) throw new Error("The server is missing");
    expect(await h.supervisor.certificates.pollServer(current)).toBe(0);
    expect(remote.probed.at(-1)).toEqual([host]);
    const domain = (await h.api("GET", `/resources/${resource.id}/domains`)).body.items[0];
    expect(domain.certificate).toEqual({
      status: "valid",
      issuer: "Caddy Local Authority",
      notAfter: "2027-01-01T00:00:00.000Z",
    });
    expect(h.events.filter(event => event.name === "certificate.status_changed").at(-1)).toMatchObject({
      payload: { host, status: "valid", strategy: "auto_http01", resourceId: resource.id },
    });

    remote.certificates.set(host, { state: "failed", message: "handshake refused" });
    await h.supervisor.certificates.pollAll();
    expect((await h.api("GET", `/resources/${resource.id}/domains`)).body.items[0].certificate).toEqual({
      status: "error",
      error: "handshake refused",
    });
  });
});

describe("activation probes after a restart (NTA-106)", () => {
  test("a poller that starts resumes the probes still due for a recent activation, not an old one", async () => {
    const server = await onlineServer();
    const { resource } = await remoteEnvironment(server.id);
    const deployment = await deployed(resource.id, "active");
    const host = (await h.api("GET", `/resources/${resource.id}/domains`)).body.items[0].host as string;
    const remote = h.remoteAgent(server.id);
    remote.certificates.set(host, { state: "active", issuer: "Test CA", notAfter: "2027-01-01T00:00:00.000Z" });
    const activatedAt = new Date(deployment.activatedAt as string).getTime();

    // 34.9 s after the activation, as an API restarted in between sees it: the 30 s probe is due in 100 ms.
    const restarted = createCertificatePoller({
      repositories: h.repositories,
      agents: h.agents,
      activationDelaysMs: [5_000, 30_000, 120_000],
      now: () => new Date(activatedAt + 34_900),
      log: () => undefined,
    });
    try {
      restarted.start();
      await until(async () => remote.probed.some(hosts => hosts.includes(host)));
      await until(
        async () =>
          (await h.api("GET", `/resources/${resource.id}/domains`)).body.items[0].certificate.status === "valid"
      );
    } finally {
      await restarted.stop();
    }

    // Past the window (5 s + 30 s + 2 min), the five-minute poll takes over.
    const late = createCertificatePoller({
      repositories: h.repositories,
      agents: h.agents,
      activationDelaysMs: [5_000, 30_000, 120_000],
      now: () => new Date(activatedAt + 156_000),
      log: () => undefined,
    });
    await h.database.db
      .update(domainAttachments)
      .set({ certStatus: "pending" })
      .where(eq(domainAttachments.resourceId, resource.id));
    late.start();
    try {
      expect(await late.resumeActivations()).not.toContain(resource.id);
    } finally {
      await late.stop();
    }
  });
});

describe("certificate renewal", () => {
  test("an agent certificate expiring within 30 days is renewed and its new fingerprint pinned", async () => {
    const server = await onlineServer();
    await h.database.db
      .update(servers)
      .set({ certificateExpiresAt: sql`now() + interval '10 days'` })
      .where(eq(servers.id, server.id));
    const renewed = await h.supervisor.renewal.renewDue();
    expect(renewed.map(entry => entry.id)).toContain(server.id);
    const remote = h.remoteAgent(server.id);
    const installed = remote.installed.at(-1) ?? "";
    const stored = (await h.api("GET", `/servers/${server.id}`)).body;
    expect(stored.certificateFingerprint).toBe(h.ca.fingerprint(installed));
    expect(stored.certificateFingerprint).not.toBe(server.certificateFingerprint);
    expect(new Date(stored.certificateExpiresAt).getTime()).toBeGreaterThan(Date.now() + 80 * 86_400_000);
    expect(h.ca.issued.at(-1)).toMatchObject({ subject: agentSubject(server.slug), days: LEAF_CERTIFICATE_DAYS });
    // The next call reaches the agent through a connection pinned to the new certificate.
    h.agents.forServer(server.id);
    expect(remote.connections.at(-1)?.certificateFingerprint).toBe(stored.certificateFingerprint);
    // Not due any more.
    expect((await h.supervisor.renewal.renewDue()).map(entry => entry.id)).not.toContain(server.id);
  });

  test("the pin is the certificate the CA signed, never a fingerprint the agent reports (L4)", async () => {
    const server = await onlineServer();
    const remote = h.remoteAgent(server.id);
    remote.reportedFingerprint = "ab".repeat(32);
    await h.database.db
      .update(servers)
      .set({ certificateExpiresAt: sql`now() + interval '10 days'` })
      .where(eq(servers.id, server.id));
    try {
      expect((await h.supervisor.renewal.renewDue()).map(entry => entry.id)).not.toContain(server.id);
    } finally {
      remote.reportedFingerprint = undefined;
    }
    const stored = (await h.api("GET", `/servers/${server.id}`)).body;
    expect(stored.certificateFingerprint).not.toBe("ab".repeat(32));
    expect(stored.certificateFingerprint).toBe(server.certificateFingerprint);
  });
});
