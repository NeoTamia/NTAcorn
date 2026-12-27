import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { stat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { X509Certificate } from "node:crypto";
import packageJson from "../../package.json" with { type: "json" };
import {
  AGENT_PATHS,
  AgentHealthSchema,
  OperationEventSchema,
  type LogLine,
  type OperationEvent,
} from "@neotamia/ntacorn-contracts";
import {
  createFakeRuntime,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
  type FakeRuntime,
} from "@neotamia/ntacorn-test-utils";
import { Value } from "typebox/value";
import { startAgent, type RunningAgent } from "@/bootstrap";
import { createIdentityStore } from "@/certificates/identity";
import { ensureIdentity } from "@/certificates/join";
import { loadAgentEnv, type AgentEnv } from "@/env";
import type { Logger } from "@/logger";
import { clientFetch, startFakeControlPlane, type FakeControlPlane } from "../support/control-plane";
import { createTestCa, opensslAvailable, type TestCa } from "../support/pki";
import { readSse } from "../support/sse";

// The agent end to end without Docker: join against a fake control plane, mTLS with certificates
// of a test CA (openssl CLI), the routes over HTTPS with a fake runtime. Ephemeral ports.

let ca: TestCa;
let foreignCa: TestCa;
let plane: FakeControlPlane;
let stateDir: string;
let runtime: FakeRuntime;
let agent: RunningAgent | undefined;
const logLines: string[] = [];
const captureLog: Logger = (level, event, fields) => logLines.push(JSON.stringify({ level, event, ...fields }));

async function env(overrides: Record<string, string | undefined> = {}): Promise<AgentEnv> {
  return loadAgentEnv({
    ACORN_AGENT_ENDPOINT: "https://127.0.0.1:18520",
    ACORN_AGENT_LISTEN: "127.0.0.1:0",
    ACORN_AGENT_STATE_DIR: stateDir,
    ACORN_CONTROL_PLANE_URL: plane.url,
    ACORN_JOIN_TOKEN: plane.token,
    // No Docker in unit tests: health reports the engine as unreachable.
    ACORN_DOCKER_SOCKET: join(stateDir, "no-docker.sock"),
    ACORN_EDGE_CONTAINER: "acorn-caddy-unit",
    ACORN_EDGE_PROBE_ADDRESS: "127.0.0.1:9",
    ...overrides,
  });
}

async function start(overrides: Record<string, string | undefined> = {}): Promise<RunningAgent> {
  agent = await startAgent(await env(overrides), {
    log: captureLog,
    joinAttempts: 3,
    runtime: () => runtime,
  });
  return agent;
}

const url = (path: string) => `https://127.0.0.1:${agent?.port}${path}`;
const asControlPlane = () => clientFetch(plane.client, ca.caPem);

function deployBody(key: string) {
  const ids = { ...testIds(), instanceId: plane.instanceId };
  const context = makeContext({ ids });
  const spec = makeDeploymentSpec({
    config: makeEffectiveConfig(context),
    instanceId: ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: 1,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "web" },
    artifact: { imageRef: "traefik/whoami" },
  });
  return { kind: "deploy", idempotencyKey: key, deploy: { spec } };
}

/** The fingerprint of the certificate the agent presents on a fresh connection. */
function servedFingerprint(): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: "127.0.0.1",
      port: agent?.port ?? 0,
      ca: ca.caPem,
      cert: plane.client.certificatePem,
      key: plane.client.keyPem,
    });
    socket.once("secureConnect", () => {
      resolve(socket.getPeerCertificate().fingerprint256.replaceAll(":", "").toLowerCase());
      socket.destroy();
    });
    socket.once("error", reject);
  });
}

beforeAll(async () => {
  if (!opensslAvailable) return;
  ca = await createTestCa();
  foreignCa = await createTestCa("Foreign CA");
});

afterAll(async () => {
  if (!opensslAvailable) return;
  await ca.dispose();
  await foreignCa.dispose();
});

describe.skipIf(!opensslAvailable)("agent", () => {
  afterEach(async () => {
    await agent?.stop();
    agent = undefined;
    await plane.stop();
    await rm(stateDir, { recursive: true, force: true });
    logLines.length = 0;
  });

  async function fresh(): Promise<void> {
    plane = await startFakeControlPlane(ca);
    stateDir = await mkdtemp(join(tmpdir(), "acorn-agent-unit-"));
    runtime = createFakeRuntime();
  }

  test("joins once with its token, keeps its state in 0600 files and reuses it", async () => {
    await fresh();
    const first = await start();
    expect(first).toMatchObject({ serverId: plane.serverId, instanceId: plane.instanceId });
    const [request] = plane.requests;
    expect(request).toMatchObject({
      token: plane.token,
      endpoint: "https://127.0.0.1:18520",
      agentVersion: packageJson.version,
    });
    expect(request?.csrPem).toContain("BEGIN CERTIFICATE REQUEST");

    for (const file of ["agent-key.pem", "agent.json"])
      expect((await stat(join(stateDir, "identity", file))).mode & 0o777).toBe(0o600);
    expect((await stat(join(stateDir, "identity"))).mode & 0o777).toBe(0o700);
    // The token, the key and the certificates never reach the logs.
    const logs = logLines.join("\n");
    expect(logs).toContain("agent.joined");
    expect(logs).not.toContain(plane.token);
    expect(logs).not.toContain("PRIVATE KEY");
    expect(logs).not.toContain("BEGIN CERTIFICATE");

    await first.stop();
    agent = undefined;
    // No token any more: the saved state is enough, and the control plane is not called again.
    const second = await start({ ACORN_JOIN_TOKEN: undefined, ACORN_CONTROL_PLANE_URL: undefined });
    expect(second.serverId).toBe(plane.serverId);
    expect(plane.requests).toHaveLength(1);
    const health = await asControlPlane()(url(AGENT_PATHS.health));
    expect(health.status).toBe(200);
  });

  test("fails the first start on a refused token, retries a control plane error", async () => {
    await fresh();
    await expect(start({ ACORN_JOIN_TOKEN: `wrong-${plane.token}` })).rejects.toMatchObject({
      code: "JOIN_TOKEN_INVALID",
    });
    expect(logLines.join("\n")).not.toContain(plane.token);
    await expect(start({ ACORN_JOIN_TOKEN: undefined })).rejects.toThrow(
      "ACORN_JOIN_TOKEN_FILE or ACORN_JOIN_TOKEN is required"
    );

    plane.failWith = 503;
    setTimeout(() => (plane.failWith = undefined), 500);
    const joined = await start();
    expect(joined.serverId).toBe(plane.serverId);
    expect(plane.requests.length).toBeGreaterThan(2);
  });

  test("joins over plain HTTP only on loopback, or with the development flag", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acorn-agent-http-"));
    const calls: string[] = [];
    const refuse = (async (input: string | URL | Request) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response(null, { status: 401 });
    }) as unknown as typeof fetch;
    const joinWith = (controlPlaneUrl: string, allowHttpControlPlane?: boolean) =>
      ensureIdentity({
        store: createIdentityStore(join(dir, "identity")),
        controlPlaneUrl,
        allowHttpControlPlane,
        joinToken: "t".repeat(40),
        endpoint: "https://node-2.example.test:7443",
        agentVersion: packageJson.version,
        fetch: refuse,
        attempts: 1,
      });
    try {
      // Refused before any request: the token never travels.
      await expect(joinWith("http://acorn.example.test")).rejects.toThrow("https");
      await expect(joinWith("http://10.0.0.5:8080")).rejects.toThrow("ACORN_ALLOW_HTTP_CONTROL_PLANE");
      expect(calls).toEqual([]);
      for (const allowed of ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"])
        // oxlint-disable-next-line no-await-in-loop -- one join attempt at a time
        await expect(joinWith(allowed)).rejects.toMatchObject({ code: "JOIN_TOKEN_INVALID" });
      await expect(joinWith("http://acorn.example.test", true)).rejects.toMatchObject({ code: "JOIN_TOKEN_INVALID" });
      await expect(joinWith("https://acorn.example.test")).rejects.toMatchObject({ code: "JOIN_TOKEN_INVALID" });
      expect(calls).toHaveLength(5);
      expect(
        (
          await loadAgentEnv({
            ACORN_AGENT_ENDPOINT: "https://n.example.test:7443",
            ACORN_ALLOW_HTTP_CONTROL_PLANE: "true",
          })
        ).allowHttpControlPlane
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("joins only a control plane whose CA has ACORN_CA_FINGERPRINT, checked before the token leaves (NTA-112)", async () => {
    await fresh();
    const expected = ca.fingerprint(ca.caPem);
    // Another CA on the CA route: refused before any join request, so the token never travels.
    await expect(start({ ACORN_CA_FINGERPRINT: foreignCa.fingerprint(foreignCa.caPem) })).rejects.toMatchObject({
      code: "AGENT_REJECTED",
      message: expect.stringContaining("ACORN_CA_FINGERPRINT"),
    });
    expect(plane.caRequests).toBe(1);
    expect(plane.requests).toEqual([]);
    // The right CA on its route, then another one in the join answer: refused too, nothing saved.
    plane.servedCaPem = { join: foreignCa.caPem };
    await expect(start({ ACORN_CA_FINGERPRINT: expected })).rejects.toMatchObject({ code: "AGENT_REJECTED" });
    expect(await createIdentityStore(join(stateDir, "identity")).load()).toBeNull();
    await plane.stop();
    await fresh();

    // The fingerprint as openssl prints it (colons, upper case) joins.
    const printed = (ca.fingerprint(ca.caPem).toUpperCase().match(/../g) ?? []).join(":");
    const joined = await start({ ACORN_CA_FINGERPRINT: printed });
    expect(joined.serverId).toBe(plane.serverId);
    expect(plane.caRequests).toBe(1);
    expect(logLines.join("\n")).not.toContain("agent.ca_not_pinned");
    await expect(env({ ACORN_CA_FINGERPRINT: "abc" })).rejects.toThrow("ACORN_CA_FINGERPRINT");
  });

  test("serves only the control plane certificate of the instance CA (I23)", async () => {
    await fresh();
    await start();
    const health = await asControlPlane()(url(AGENT_PATHS.health));
    expect(health.status).toBe(200);
    const body: unknown = await health.json();
    expect(Value.Check(AgentHealthSchema, body)).toBe(true);
    expect(body).toMatchObject({
      ok: false,
      runtime: "docker",
      serverId: plane.serverId,
      agentVersion: packageJson.version,
      edge: { container: "acorn-caddy-unit", running: false },
    });

    const refused = async (fetcher: typeof fetch) =>
      fetcher(url(AGENT_PATHS.health)).then(
        response => response.status,
        () => "refused"
      );
    // No client certificate, or one of another CA: the handshake fails.
    expect(await refused(clientFetch(undefined, ca.caPem))).toBe("refused");
    const otherCa = await foreignCa.issue(`control-plane:${plane.instanceId}`, "client");
    expect(await refused(clientFetch(otherCa, ca.caPem))).toBe("refused");
    // A certificate of the instance CA with another subject: 403, the routes are never reached.
    const otherSubject = await ca.issue(`control-plane:${Bun.randomUUIDv7()}`, "client");
    const forbidden = await clientFetch(otherSubject, ca.caPem)(url(AGENT_PATHS.health));
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: "FORBIDDEN" });
    const agentCertificate = await ca.issue("agent:node-3", "client");
    expect(await refused(clientFetch(agentCertificate, ca.caPem))).toBe(403);
    expect(logLines.some(line => line.includes(AGENT_PATHS.health) && line.includes("403"))).toBe(false);
  });

  test("streams an operation over SSE, resumes it and answers resource commands", async () => {
    await fresh();
    await start();
    const call = asControlPlane();
    const post = (path: string, body: unknown) =>
      call(url(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const started = await post(AGENT_PATHS.operations, deployBody("d1:deploy"));
    expect(started.status).toBe(202);
    const { operationId } = (await started.json()) as { operationId: string };
    expect(await (await post(AGENT_PATHS.operations, deployBody("d1:deploy"))).json()).toEqual({ operationId });

    const eventsPath = AGENT_PATHS.operationEvents.replace(":operationId", operationId);
    const messages = await readSse(await call(url(eventsPath)));
    const entries = messages.map(message => message.data as OperationEvent);
    expect(entries.every(entry => Value.Check(OperationEventSchema, entry))).toBe(true);
    expect(messages.map(message => Number(message.id))).toEqual(entries.map(entry => entry.seq));
    expect(entries.some(entry => entry.type === "event" && entry.event.data?.step === "verify")).toBe(true);
    expect(entries.at(-1)).toMatchObject({ type: "result", result: { healthy: true } });
    const resumed = await readSse(await call(url(`${eventsPath}?after=${entries.length - 1}`)));
    expect(resumed.map(message => message.data)).toEqual([entries.at(-1)]);
    expect((await call(url(AGENT_PATHS.operationEvents.replace(":operationId", Bun.randomUUIDv7())))).status).toBe(404);

    // The payload must match the kind.
    expect((await post(AGENT_PATHS.operations, { kind: "build", idempotencyKey: "x", deploy: {} })).status).toBe(422);

    const spec = runtime.applied[0];
    const ref = {
      instanceId: plane.instanceId,
      projectId: spec?.project.id,
      environmentId: spec?.environment.id,
      resourceId: spec?.resource.id,
    };
    expect(await (await post(AGENT_PATHS.status, ref)).json()).toEqual({ state: "running", services: [] });
    expect((await post(AGENT_PATHS.restart, ref)).status).toBe(202);
    expect((await post(AGENT_PATHS.remove, { ...ref, volumes: "per-retention" })).status).toBe(202);
    expect(runtime.removed).toHaveLength(1);
    expect((await post(AGENT_PATHS.stop, { ...ref, serverId: Bun.randomUUIDv7() })).status).toBe(422);
    expect((await post(AGENT_PATHS.stop, { ...ref, instanceId: Bun.randomUUIDv7() })).status).toBe(422);

    const line: LogLine = { at: "2026-12-25T06:00:00.000Z", stream: "stdout", service: "web", line: "GET /" };
    runtime.logs = async function* () {
      yield line;
    };
    const query = new URLSearchParams({ ...(ref as Record<string, string>), tail: "10", follow: "false" });
    const logs = await call(url(`${AGENT_PATHS.logs}?${query}`));
    expect(logs.headers.get("content-type")).toContain("text/event-stream");
    expect((await readSse(logs)).map(message => message.data)).toEqual([line]);
  });

  test("renews its certificate: CSR, then the signed certificate swaps the TLS identity", async () => {
    await fresh();
    await start();
    const call = asControlPlane();
    const before = await servedFingerprint();

    const csr = await call(url(AGENT_PATHS.certificateCsr), { method: "POST" });
    expect(csr.status).toBe(200);
    const { csrPem } = (await csr.json()) as { csrPem: string };
    expect((await stat(join(stateDir, "identity", "pending-key.pem"))).mode & 0o777).toBe(0o600);

    const put = (certificatePem: string) =>
      call(url(AGENT_PATHS.certificate), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ certificatePem }),
      });
    // A certificate of another key, or of another CA, is refused.
    expect((await put((await ca.issue("agent:node-2", "server", ["127.0.0.1"])).certificatePem)).status).toBe(422);
    expect((await put(await foreignCa.signCsr(csrPem, { subject: "agent:node-2", sans: ["127.0.0.1"] }))).status).toBe(
      422
    );

    const signed = await ca.signCsr(csrPem, { subject: "agent:node-2", sans: ["127.0.0.1"], days: 2 });
    const installed = await put(signed);
    expect(installed.status).toBe(200);
    const fingerprint = new X509Certificate(signed).fingerprint256.replaceAll(":", "").toLowerCase();
    expect(await installed.json()).toEqual({
      fingerprint,
      notAfter: new Date(new X509Certificate(signed).validTo).toISOString(),
    });
    expect(await servedFingerprint()).toBe(fingerprint);
    expect(fingerprint).not.toBe(before);
    // Still mutual TLS after the swap.
    await expect(clientFetch(undefined, ca.caPem)(url(AGENT_PATHS.health))).rejects.toThrow();
    const health = (await (await call(url(AGENT_PATHS.health))).json()) as { certificateExpiresAt: string };
    expect(health.certificateExpiresAt).toBe(new Date(new X509Certificate(signed).validTo).toISOString());

    // The renewed identity survives a restart.
    await agent?.stop();
    agent = undefined;
    await start({ ACORN_JOIN_TOKEN: undefined });
    expect(await servedFingerprint()).toBe(fingerprint);
  });
});

describe("configuration", () => {
  test("validates the environment before anything starts", async () => {
    const base = { ACORN_AGENT_ENDPOINT: "https://node-2.example.test:7443" };
    expect(await loadAgentEnv(base)).toMatchObject({
      endpoint: "https://node-2.example.test:7443",
      listen: { hostname: "0.0.0.0", port: 7443 },
      stateDir: "/var/lib/acorn",
      edgeContainer: "acorn-caddy",
      edgeProbe: { hostname: "acorn-caddy", port: 443 },
      allowFileGitUrls: false,
    });
    expect(
      await loadAgentEnv({ ...base, ACORN_AGENT_LISTEN: "[::]:18520", ACORN_EDGE_PROBE_ADDRESS: "127.0.0.1" })
    ).toMatchObject({ listen: { hostname: "::", port: 18520 }, edgeProbe: { hostname: "127.0.0.1", port: 443 } });
    await expect(loadAgentEnv({})).rejects.toThrow("ACORN_AGENT_ENDPOINT");
    await expect(loadAgentEnv({ ACORN_AGENT_ENDPOINT: "http://node:7443" })).rejects.toThrow("ACORN_AGENT_ENDPOINT");
    await expect(loadAgentEnv({ ...base, ACORN_AGENT_LISTEN: "7443" })).rejects.toThrow("ACORN_AGENT_LISTEN");
    await expect(loadAgentEnv({ ...base, ACORN_JOIN_TOKEN: "short" })).rejects.toThrow("32 to 256");
    // The message never repeats the token.
    await expect(loadAgentEnv({ ...base, ACORN_JOIN_TOKEN: "short" })).rejects.not.toThrow("short characters");
    await expect(loadAgentEnv({ ...base, ACORN_CONTROL_PLANE_URL: "ftp://api" })).rejects.toThrow(
      "ACORN_CONTROL_PLANE_URL"
    );
  });

  test("reads the join token from ACORN_JOIN_TOKEN_FILE first, without ever repeating it", async () => {
    const base = { ACORN_AGENT_ENDPOINT: "https://node-2.example.test:7443" };
    const dir = await mkdtemp(join(tmpdir(), "acorn-agent-token-"));
    try {
      const fromFile = "f".repeat(40);
      const file = join(dir, "join-token");
      await writeFile(file, `${fromFile}\n`, { mode: 0o600 });
      // The file wins over the variable, and its trailing newline is dropped.
      expect(
        (await loadAgentEnv({ ...base, ACORN_JOIN_TOKEN: "e".repeat(40), ACORN_JOIN_TOKEN_FILE: file })).joinToken
      ).toBe(fromFile);
      expect((await loadAgentEnv({ ...base, ACORN_JOIN_TOKEN: "e".repeat(40) })).joinToken).toBe("e".repeat(40));
      // An empty file (Compose mounts /dev/null without a token file) gives no token at all.
      expect(
        (await loadAgentEnv({ ...base, ACORN_JOIN_TOKEN: "e".repeat(40), ACORN_JOIN_TOKEN_FILE: "/dev/null" }))
          .joinToken
      ).toBeUndefined();
      // An empty variable is unset, as Compose passes it.
      expect((await loadAgentEnv({ ...base, ACORN_JOIN_TOKEN_FILE: "" })).joinToken).toBeUndefined();

      const short = join(dir, "short");
      await writeFile(short, "tiny-secret-value", { mode: 0o600 });
      const refusal = loadAgentEnv({ ...base, ACORN_JOIN_TOKEN_FILE: short });
      await expect(refusal).rejects.toThrow("32 to 256");
      await expect(refusal).rejects.not.toThrow("tiny-secret-value");
      await expect(loadAgentEnv({ ...base, ACORN_JOIN_TOKEN_FILE: join(dir, "missing") })).rejects.toThrow(
        "ACORN_JOIN_TOKEN_FILE cannot be read"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
