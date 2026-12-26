import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@neotamia/ntacorn-contracts";
import { createAgentTreaty, createRemoteAgent, type RemoteAgentOptions } from "@/index";
import {
  DEPLOY_RESULT,
  createFakeAgent,
  createTestPki,
  deploymentSpec,
  refOf,
  serverId,
  type FakeAgent,
  type TestPki,
} from "./support";

// RemoteAgent against a fake agent served over mutual TLS on 127.0.0.1:18535 (lot L's ports).

const PORT = 18535;
let pki: TestPki;
let agent: FakeAgent;

beforeAll(async () => {
  pki = await createTestPki();
});
afterAll(() => pki.cleanup());
beforeEach(async () => {
  agent = createFakeAgent(pki, PORT);
  await agent.start();
});
afterEach(() => agent.stop());

function remote(options: Partial<RemoteAgentOptions> = {}) {
  const fetch = pki.fetch();
  const client = createRemoteAgent({ endpoint: agent.endpoint, fetch, serverId, retryDelayMs: 20, ...options });
  return { client, fetch };
}

function context(signal = new AbortController().signal) {
  const events: RuntimeEvent[] = [];
  return { events, ctx: { signal, emit: (event: RuntimeEvent) => events.push(event) } };
}

const step = (message: string): RuntimeEvent => ({ type: "step", message });

describe("RemoteAgent operations over mTLS", () => {
  test("deploys: starts the operation by key, relays its events and returns its result", async () => {
    agent.controls.onStart = operation => {
      void (async () => {
        for (const message of ["pull", "apply", "verify"]) {
          // oxlint-disable-next-line no-await-in-loop -- events come one after the other
          await Bun.sleep(10);
          agent.push(operation, { type: "event", event: step(message) });
        }
        agent.push(operation, { type: "result", result: DEPLOY_RESULT });
      })();
    };
    const spec = deploymentSpec();
    const { client, fetch } = remote();
    const { events, ctx } = context();

    expect(await client.deploy(spec, ctx)).toEqual(DEPLOY_RESULT);
    expect(events).toEqual([step("pull"), step("apply"), step("verify")]);
    expect(agent.calls.starts).toHaveLength(1);
    expect(agent.calls.starts[0]).toMatchObject({ kind: "deploy", idempotencyKey: `${spec.deploymentId}:deploy` });
    expect(agent.calls.starts[0]?.deploy?.spec).toMatchObject({
      deploymentId: spec.deploymentId,
      services: [{ key: "web" }],
    });
    expect(agent.calls.events).toEqual([{ operationId: agent.only().id, after: 0 }]);
    fetch.close();
  });

  test("sends the frozen secrets of the spec in the operation, by key (M5-A)", async () => {
    agent.controls.onStart = operation => agent.push(operation, { type: "result", result: DEPLOY_RESULT });
    const spec = deploymentSpec();
    spec.secrets = [
      { key: "API_KEY", secretRef: { provider: "vault-1", key: "api" }, target: { kind: "file", path: "/etc/api" } },
    ];
    spec.services[0]!.secrets = ["API_KEY"];
    const { client, fetch } = remote();
    const { ctx } = context();
    await client.deploy(spec, { ...ctx, resolveSecret: { resolve: async () => "frozen-api-key" } });
    expect(agent.calls.starts[0]?.deploy?.secrets).toEqual([{ key: "API_KEY", value: "frozen-api-key" }]);
    // Without secrets in the spec, the operation carries none.
    await client.deploy(deploymentSpec(), ctx);
    expect(agent.calls.starts[1]?.deploy).not.toHaveProperty("secrets");
    fetch.close();
  });

  test("resumes the event stream with after=<seq> after a forced cut", async () => {
    agent.controls.cutNextAfter = 2;
    agent.controls.onStart = operation => {
      for (let index = 1; index <= 4; index++) agent.push(operation, { type: "event", event: step(`step ${index}`) });
      agent.push(operation, { type: "result", result: DEPLOY_RESULT });
    };
    const { client, fetch } = remote();
    const { events, ctx } = context();

    expect(await client.deploy(deploymentSpec(), ctx)).toEqual(DEPLOY_RESULT);
    // Each event exactly once, in order, across the two connections.
    expect(events.map(event => event.message)).toEqual(["step 1", "step 2", "step 3", "step 4"]);
    expect(agent.calls.events.map(call => call.after)).toEqual([0, 2]);
    fetch.close();
  });

  test("reconnects after a silent stream, and keep-alive comments hold it open", async () => {
    const { client, fetch } = remote({ streamIdleTimeoutMs: 150 });
    const { events, ctx } = context();
    const deploying = client.deploy(deploymentSpec(), ctx);
    await agent.waitFor(() => agent.calls.events.length === 1);
    await Bun.sleep(400);
    const silentReconnections = agent.calls.events.length;
    expect(silentReconnections).toBeGreaterThanOrEqual(2);
    expect(agent.calls.events.every(call => call.after === 0)).toBe(true);

    agent.controls.keepAliveMs = 50;
    await agent.waitFor(() => agent.calls.events.length > silentReconnections);
    const held = agent.calls.events.length;
    await Bun.sleep(400);
    expect(agent.calls.events.length).toBe(held);
    agent.push(agent.only(), { type: "event", event: step("late") });
    agent.push(agent.only(), { type: "result", result: DEPLOY_RESULT });
    expect(await deploying).toEqual(DEPLOY_RESULT);
    expect(events).toEqual([step("late")]);
    fetch.close();
  });

  test("reattaches when the agent restarts during the operation", async () => {
    const { client, fetch } = remote({ reattachTimeoutMs: 5_000 });
    const { events, ctx } = context();
    const deploying = client.deploy(deploymentSpec(), ctx);
    await agent.waitFor(() => agent.operations.size === 1);
    const operation = agent.only();
    agent.push(operation, { type: "event", event: step("before") });
    await agent.waitFor(() => events.length === 1);

    await agent.stop();
    await Bun.sleep(150);
    agent.push(operation, { type: "event", event: step("while down") });
    await agent.start();
    await agent.waitFor(() => agent.calls.events.length >= 2);
    agent.push(operation, { type: "result", result: DEPLOY_RESULT });

    expect(await deploying).toEqual(DEPLOY_RESULT);
    expect(events.map(event => event.message)).toEqual(["before", "while down"]);
    expect(agent.calls.events.at(-1)?.after).toBe(1);
    fetch.close();
  });

  test("is idempotent: the same deployment started twice is one operation", async () => {
    const spec = deploymentSpec();
    const { client, fetch } = remote();
    const first = client.deploy(spec, context().ctx);
    const second = client.deploy(spec, context().ctx);
    await agent.waitFor(() => agent.calls.starts.length === 2);
    agent.push(agent.only(), { type: "result", result: DEPLOY_RESULT });
    expect(await Promise.all([first, second])).toEqual([DEPLOY_RESULT, DEPLOY_RESULT]);
    expect(agent.operations.size).toBe(1);

    // Raw double POST through the typed Eden client.
    const treaty = createAgentTreaty(agent.endpoint, fetch);
    const body = { kind: "deploy" as const, idempotencyKey: `${spec.deploymentId}:deploy`, deploy: { spec } };
    const [a, b] = await Promise.all([treaty.v1.operations.post(body), treaty.v1.operations.post(body)]);
    expect(a.status).toBe(202);
    expect(a.data).toEqual({ operationId: agent.only().id });
    expect(b.data).toEqual(a.data);
    fetch.close();
  });

  test("cancels the remote operation when the signal aborts", async () => {
    const controller = new AbortController();
    const { client, fetch } = remote();
    const { events, ctx } = context(controller.signal);
    agent.controls.onStart = operation => agent.push(operation, { type: "event", event: step("building") });
    const deploying = client.deploy(deploymentSpec(), ctx);
    await agent.waitFor(() => events.length === 1);

    controller.abort();
    await expect(deploying).rejects.toMatchObject({ code: "CANCELLED" });
    const operation = agent.only();
    expect(agent.calls.cancels).toEqual([operation.id]);
    expect(operation.journal.at(-1)).toMatchObject({ type: "error", error: { code: "CANCELLED" } });
    fetch.close();
  });

  test("fails with AGENT_UNREACHABLE once the agent stays away for reattachTimeoutMs", async () => {
    const { client, fetch } = remote({ reattachTimeoutMs: 300 });
    const { events, ctx } = context();
    agent.controls.onStart = operation => agent.push(operation, { type: "event", event: step("started") });
    const deploying = client.deploy(deploymentSpec(), ctx);
    await agent.waitFor(() => events.length === 1);

    await agent.stop();
    const stoppedAt = Date.now();
    await expect(deploying).rejects.toMatchObject({ code: "AGENT_UNREACHABLE" });
    const waited = Date.now() - stoppedAt;
    expect(waited).toBeGreaterThanOrEqual(280);
    expect(waited).toBeLessThan(3_000);

    // Down from the start: the idempotent POST is retried for the same delay.
    const startedAt = Date.now();
    await expect(client.deploy(deploymentSpec(), context().ctx)).rejects.toMatchObject({ code: "AGENT_UNREACHABLE" });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(280);
    fetch.close();
  });

  test("keeps the code of the operation's error and reports a lost operation as INTERRUPTED", async () => {
    agent.controls.onStart = operation =>
      agent.push(operation, { type: "error", error: { code: "HEALTHCHECK_FAILED", message: "web is unhealthy" } });
    const { client, fetch } = remote();
    await expect(client.deploy(deploymentSpec(), context().ctx)).rejects.toMatchObject({
      code: "HEALTHCHECK_FAILED",
      message: "web is unhealthy",
    });

    agent.controls.onStart = () => undefined;
    const { events, ctx } = context();
    const deploying = client.deploy(deploymentSpec(), ctx);
    await agent.waitFor(() => agent.calls.events.length === 2);
    await agent.stop();
    agent.forget();
    await agent.start();
    await expect(deploying).rejects.toMatchObject({ code: "INTERRUPTED" });
    expect(events).toEqual([]);
    fetch.close();
  });

  test("rejects a result that does not match the operation kind", async () => {
    agent.controls.onStart = operation =>
      agent.push(operation, { type: "result", result: { imageRef: "not-a-deploy-result" } });
    const { client, fetch } = remote();
    await expect(client.deploy(deploymentSpec(), context().ctx)).rejects.toMatchObject({
      code: "AGENT_REJECTED",
      message: "The agent sent an invalid deploy result",
    });
    fetch.close();
  });

  test("builds on the node from the repository and commit, relaying logs", async () => {
    agent.controls.onStart = operation => {
      agent.push(operation, { type: "event", event: { type: "log", message: "#1 building" } });
      agent.push(operation, { type: "event", event: { type: "warning", message: "no cache" } });
      agent.push(operation, { type: "result", result: { imageRef: "acorn/web:1" } });
    };
    const spec = deploymentSpec();
    const lines: string[] = [];
    const repository = { url: "https://git.example.test/shop.git", ref: "main" };
    const { client, fetch } = remote();
    const artifact = await client.build(
      {
        instanceId: spec.instanceId,
        projectId: spec.project.id,
        environmentId: spec.environment.id,
        resourceId: spec.resource.id,
        deploymentId: spec.deploymentId,
        build: { type: "dockerfile" },
        source: { path: "/control-plane/checkout", commitSha: "0123456789abcdef" },
        repository,
      },
      { signal: new AbortController().signal, log: { write: line => lines.push(line) }, credential: "token-1" }
    );
    expect(artifact).toEqual({ imageRef: "acorn/web:1" });
    expect(lines).toEqual(["#1 building", "warning: no cache"]);
    expect(agent.calls.starts[0]).toMatchObject({
      kind: "build",
      idempotencyKey: `${spec.deploymentId}:build`,
      build: { source: { git: repository, commitSha: "0123456789abcdef", credential: "token-1" } },
    });
    fetch.close();
  });

  test("reconciles with the server id stamped on the desired state", async () => {
    const report = {
      networksCreated: [],
      networksRemoved: [],
      edgeAttached: ["acorn-net"],
      edgeDetached: [],
      orphanProjectsRemoved: [],
      errors: [],
    };
    agent.controls.onStart = operation => agent.push(operation, { type: "result", result: report });
    const { client, fetch } = remote();
    const desired = { instanceId: deploymentSpec().instanceId, deployments: [], networks: [] };
    expect(await client.reconcile(desired, context().ctx)).toEqual(report);
    expect(agent.calls.starts[0]).toMatchObject({
      kind: "reconcile",
      reconcile: { desired: { ...desired, serverId } },
    });
    expect(agent.calls.starts[0]?.idempotencyKey).toEndWith(":reconcile");
    fetch.close();
  });
});

describe("RemoteAgent commands over mTLS", () => {
  test("health, resource commands, status, probes and certificate renewal", async () => {
    const { client, fetch } = remote();
    const ref = refOf(deploymentSpec());
    expect(await client.health()).toEqual({ ok: true, runtime: "docker", serverId, agentVersion: "0.0.0-test" });
    await client.restart(ref);
    await client.stop(ref);
    await client.remove(ref, { volumes: "per-retention" });
    expect((await client.status(ref)).state).toBe("running");
    expect(agent.calls.commands).toEqual([
      { path: "restart", body: { ...ref, serverId } },
      { path: "stop", body: { ...ref, serverId } },
      { path: "remove", body: { ...ref, serverId, volumes: "per-retention" } },
      { path: "status", body: { ...ref, serverId } },
    ]);
    expect(await client.probeCertificates(["web.example.test"])).toEqual([
      {
        host: "web.example.test",
        state: "active",
        issuer: "Caddy Local Authority",
        checkedAt: "2026-12-25T10:00:00.000Z",
      },
    ]);
    expect((await client.createCertificateCsr()).csrPem).toStartWith("-----BEGIN CERTIFICATE REQUEST-----");
    expect(await client.installCertificate("-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n")).toEqual({
      fingerprint: "a".repeat(64),
      notAfter: "2027-03-25T10:00:00.000Z",
    });
    fetch.close();
  });

  test("streams logs as server-sent events with the log options in the query", async () => {
    const { client, fetch } = remote();
    const ref = refOf(deploymentSpec());
    const lines = await Array.fromAsync(client.logs(ref, { tail: 2, follow: true, service: "web" }));
    expect(lines.map(line => line.line)).toEqual(["two", "three"]);
    expect(agent.calls.logs).toEqual([{ ...ref, serverId, tail: 2, follow: true, service: "web" }]);
    fetch.close();
  });

  test("turns an agent problem into AGENT_REJECTED", async () => {
    agent.controls.failCommands = { status: 404, code: "RESOURCE_NOT_FOUND" };
    const { client, fetch } = remote();
    await expect(client.restart(refOf(deploymentSpec()))).rejects.toMatchObject({
      code: "AGENT_REJECTED",
      details: { status: 404, agentCode: "RESOURCE_NOT_FOUND" },
    });
    fetch.close();
  });

  test("rejects an agent that does not hold the pinned certificate, without retrying", async () => {
    const fetch = pki.fetch({ pinnedFingerprint: "0".repeat(64) });
    const client = createRemoteAgent({ endpoint: agent.endpoint, fetch, reattachTimeoutMs: 5_000 });
    await expect(client.health()).rejects.toMatchObject({ code: "AGENT_REJECTED" });
    const startedAt = Date.now();
    await expect(client.deploy(deploymentSpec(), context().ctx)).rejects.toMatchObject({ code: "AGENT_REJECTED" });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(agent.calls.starts).toEqual([]);
    fetch.close();
  });

  test("reports AGENT_UNREACHABLE for a short call to a stopped agent", async () => {
    await agent.stop();
    const { client, fetch } = remote();
    await expect(client.health()).rejects.toMatchObject({ code: "AGENT_UNREACHABLE" });
    fetch.close();
  });
});
