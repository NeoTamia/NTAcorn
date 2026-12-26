import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_PATHS,
  LABELS,
  agentSubject,
  hex,
  type AgentClient,
  type RuntimeEvent,
  type RuntimeResourceRef,
  type CertificateProbeResult,
  type DeploymentSpec,
  type LogLine,
  type OperationEvent,
  type RuntimeStatus,
} from "@neotamia/ntacorn-contracts";
import { makeContext, makeDeploymentSpec, makeEffectiveConfig, testIds } from "@neotamia/ntacorn-test-utils";
import { mtlsFetch } from "@neotamia/ntacorn-transport-mtls";
import { startAgent, type RunningAgent } from "@/bootstrap";
import { loadAgentEnv } from "@/env";
import { silentLog } from "@/logger";
import { clientFetch, startFakeControlPlane, type FakeControlPlane } from "../support/control-plane";
import { createTestCa, opensslAvailable, type TestCa } from "../support/pki";
import { readSse } from "../support/sse";

// The agent against the real Docker daemon, called over mTLS as the control plane would: deploy,
// logs, restart, stop and remove of a whoami behind a test acorn-caddy started from
// deploy/agent/compose.yaml in `tls internal`, then a certificate probe of its hostname. Docker is
// shared: a random instanceId, the names and ports reserved to lot K (Compose project ntacorn-lotk,
// acorn-caddy-lotk on 18525 and 18526, agent on 18520), and everything carrying the instance label
// removed in afterAll. Set ACORN_CADDY_TEST_IMAGE to reuse an acorn-caddy image.

const available = (command: string[]) => {
  try {
    return Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};
const ready = opensslAvailable && available(["docker", "info"]) && available(["curl", "--version"]);
const TIMEOUT = 300_000;

const COMPOSE_FILE = join(import.meta.dir, "../../../../deploy/agent/compose.yaml");
const COMPOSE_PROJECT = "ntacorn-lotk";
const EDGE = "acorn-caddy-lotk";
const EDGE_HTTPS_PORT = 18526;
const AGENT_PORT = 18520;
const WHOAMI = "traefik/whoami:v1.11";
const composeEnv = {
  ...process.env,
  ACORN_EDGE_CONTAINER: EDGE,
  ACORN_EDGE_HTTP_PORT: "18525",
  ACORN_EDGE_HTTPS_PORT: String(EDGE_HTTPS_PORT),
  ACORN_BIND_ADDRESS: "127.0.0.1",
  // A private platform network: the shared acorn-platform of the other lots is never touched.
  ACORN_PLATFORM_NETWORK: "acorn-platform-lotk",
  ACORN_CADDY_IMAGE: process.env.ACORN_CADDY_TEST_IMAGE ?? "acorn-caddy:integration",
  // Required by the agent service, which this test does not start (the agent runs in-process).
  ACORN_AGENT_ENDPOINT: `https://127.0.0.1:${AGENT_PORT}`,
  // The group of the socket: the edge's Docker API proxy reads it as nobody in that group (lot J7).
  DOCKER_GID: process.env.DOCKER_GID ?? String(statSync("/var/run/docker.sock").gid),
};

let ca: TestCa;
let plane: FakeControlPlane;
let stateDir: string;
let agent: RunningAgent | undefined;
let instanceId: string;

/**
 * Lot L's RemoteAgent, loaded by path: `@neotamia/ntacorn-agent-client` already depends on this app
 * for its types, so a dependency the other way would be a workspace cycle. Only the calls this test
 * makes are typed.
 */
type RemoteAgentFactory = (options: { endpoint: string; fetch: typeof fetch; serverId?: string }) => AgentClient & {
  status(ref: RuntimeResourceRef): Promise<RuntimeStatus>;
};
const AGENT_CLIENT_ENTRY = join(import.meta.dir, "../../../../packages/agent-client/src/index.ts");

async function run(command: string[], env: Record<string, string | undefined> = process.env): Promise<string> {
  const child = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.slice(0, 3).join(" ")} exited with ${code}: ${stderr.trim()}`);
  return stdout.trim();
}

const compose = (...args: string[]) =>
  run(["docker", "compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE, ...args], composeEnv);

async function waitFor<T>(probe: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polls until the condition holds
    const value = await probe().catch(() => undefined);
    if (value !== undefined && accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met in ${timeoutMs} ms: ${JSON.stringify(value)}`);
    // oxlint-disable-next-line no-await-in-loop -- polls until the condition holds
    await Bun.sleep(500);
  }
}

async function cleanup(): Promise<void> {
  const filter = `label=${LABELS.instance}=${instanceId}`;
  const containers = (await run(["docker", "ps", "-aq", "--filter", filter])).split("\n").filter(Boolean);
  if (containers.length > 0) await run(["docker", "rm", "-f", "-v", ...containers]);
  const networks = (await run(["docker", "network", "ls", "-q", "--filter", filter])).split("\n").filter(Boolean);
  for (const network of networks) await run(["docker", "network", "rm", network]).catch(() => undefined);
  const volumes = (await run(["docker", "volume", "ls", "-q", "--filter", filter])).split("\n").filter(Boolean);
  if (volumes.length > 0) await run(["docker", "volume", "rm", ...volumes]).catch(() => undefined);
}

/** whoami of a fresh project, exposed on a hostname of this run only. */
function whoamiSpec(host: string): DeploymentSpec {
  const ids = { ...testIds(), instanceId };
  const context = makeContext({ ids });
  const config = makeEffectiveConfig(context);
  return makeDeploymentSpec({
    config: { ...config, domains: config.domains.map(domain => ({ ...domain, host })) },
    instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: 1,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "web" },
    artifact: { imageRef: WHOAMI },
  });
}

const url = (path: string) => `https://127.0.0.1:${agent?.port}${path}`;

function controlPlane() {
  const call = clientFetch(plane.client, ca.caPem);
  const post = (path: string, body: unknown) =>
    call(url(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { call, post };
}

/** `curl --resolve` through the edge's loopback port; the edge serves Caddy's internal CA. */
async function viaEdge(host: string): Promise<string> {
  return run([
    "curl",
    "--silent",
    "--insecure",
    "--max-time",
    "5",
    "--resolve",
    `${host}:${EDGE_HTTPS_PORT}:127.0.0.1`,
    `https://${host}:${EDGE_HTTPS_PORT}/`,
  ]);
}

beforeAll(async () => {
  if (!ready) return;
  ca = await createTestCa();
  plane = await startFakeControlPlane(ca, { slug: "node-lotk" });
  instanceId = plane.instanceId;
  stateDir = await mkdtemp(join(tmpdir(), "acorn-agent-it-"));
  await compose("up", "-d", "--wait", "acorn-caddy");
  agent = await startAgent(
    await loadAgentEnv({
      ACORN_AGENT_ENDPOINT: `https://127.0.0.1:${AGENT_PORT}`,
      ACORN_AGENT_LISTEN: `127.0.0.1:${AGENT_PORT}`,
      ACORN_AGENT_STATE_DIR: stateDir,
      ACORN_CONTROL_PLANE_URL: plane.url,
      ACORN_JOIN_TOKEN: plane.token,
      ACORN_EDGE_CONTAINER: EDGE,
      ACORN_EDGE_PROBE_ADDRESS: `127.0.0.1:${EDGE_HTTPS_PORT}`,
      ACORN_DOCKER_SOCKET: process.env.ACORN_DOCKER_SOCKET,
    }),
    { log: silentLog }
  );
}, TIMEOUT);

afterAll(async () => {
  if (!ready) return;
  await agent?.stop();
  await cleanup();
  await compose("down", "--volumes", "--remove-orphans").catch(() => undefined);
  await plane.stop();
  await ca.dispose();
  await rm(stateDir, { recursive: true, force: true });
}, TIMEOUT);

describe.skipIf(!ready)("acorn-agent on the real Docker engine", () => {
  test(
    "deploys, streams logs, restarts, stops and removes a whoami over mTLS, then probes its certificate",
    async () => {
      const { call, post } = controlPlane();
      const health = (await (await call(url(AGENT_PATHS.health))).json()) as Record<string, unknown>;
      expect(health).toMatchObject({ ok: true, serverId: plane.serverId, edge: { container: EDGE, running: true } });
      expect(health.dockerVersion).toBeString();

      const host = `whoami-${hex(instanceId).slice(-8)}.lotk.localhost`;
      const spec = whoamiSpec(host);
      const started = await post(AGENT_PATHS.operations, {
        kind: "deploy",
        idempotencyKey: `${spec.deploymentId}:deploy`,
        deploy: { spec },
      });
      expect(started.status).toBe(202);
      const { operationId } = (await started.json()) as { operationId: string };
      const events = (
        await readSse(await call(url(AGENT_PATHS.operationEvents.replace(":operationId", operationId))))
      ).map(message => message.data as OperationEvent);
      expect(events.at(-1)).toMatchObject({ type: "result", result: { healthy: true } });
      const steps = events.flatMap(entry => (entry.type === "event" ? [entry.event.data?.step] : []));
      expect(steps).toEqual(expect.arrayContaining(["networks", "edge", "compose", "verify"]));

      const ref = {
        instanceId,
        serverId: plane.serverId,
        projectId: spec.project.id,
        environmentId: spec.environment.id,
        resourceId: spec.resource.id,
      };
      const status = async () => ((await (await post(AGENT_PATHS.status, ref)).json()) as RuntimeStatus).state;
      expect(await status()).toBe("running");
      const inspect = JSON.parse(await run(["docker", "inspect", `${spec.runtimeProject}-web-1`])) as {
        Config: { Labels: Record<string, string> };
      }[];
      expect(inspect[0]?.Config.Labels[LABELS.server]).toBe(plane.serverId);

      // Served by the node's edge, on Caddy's internal CA.
      expect(
        await waitFor(
          () => viaEdge(host),
          body => body.includes("Hostname:")
        )
      ).toContain("Hostname:");
      const probe = async () =>
        (
          (await (await post(AGENT_PATHS.certificateProbe, { hosts: [host] })).json()) as {
            items: CertificateProbeResult[];
          }
        ).items[0];
      const certificate = await waitFor(probe, result => result?.state === "active");
      expect(certificate?.issuer).toContain("Caddy Local Authority");
      expect(Date.parse(certificate?.notAfter ?? "")).toBeGreaterThan(Date.now());
      const [unknown] = (
        (await (await post(AGENT_PATHS.certificateProbe, { hosts: [`missing-${host}`] })).json()) as {
          items: CertificateProbeResult[];
        }
      ).items;
      expect(unknown?.state).not.toBe("active");

      const query = new URLSearchParams({
        instanceId,
        projectId: ref.projectId,
        environmentId: ref.environmentId,
        resourceId: ref.resourceId,
        tail: "50",
      });
      const lines = (await readSse(await call(url(`${AGENT_PATHS.logs}?${query}`)))).map(
        message => message.data as LogLine
      );
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every(line => line.service === "web")).toBe(true);

      expect((await post(AGENT_PATHS.restart, ref)).status).toBe(202);
      expect(await waitFor(status, state => state === "running")).toBe("running");
      expect((await post(AGENT_PATHS.stop, ref)).status).toBe(202);
      expect(await status()).toBe("stopped");
      expect((await post(AGENT_PATHS.remove, { ...ref, volumes: "per-retention" })).status).toBe(202);
      expect(await status()).toBe("missing");
      const network = spec.networks[0]?.name ?? "";
      expect(await run(["docker", "network", "ls", "-q", "--filter", `name=^${network}$`])).toBe("");
    },
    TIMEOUT
  );

  test(
    "is driven by lot L's RemoteAgent with a pinned fingerprint",
    async () => {
      const { createRemoteAgent } = (await import(AGENT_CLIENT_ENTRY)) as { createRemoteAgent: RemoteAgentFactory };
      const certificatePem = await Bun.file(join(stateDir, "identity", "agent-cert.pem")).text();
      const remote = createRemoteAgent({
        endpoint: url(""),
        serverId: plane.serverId,
        fetch: mtlsFetch({
          ...plane.client,
          caPem: ca.caPem,
          pinnedFingerprint: ca.fingerprint(certificatePem),
          expectedSubject: agentSubject("node-lotk"),
        }),
      });
      expect(await remote.health()).toMatchObject({ ok: true, serverId: plane.serverId });

      const host = `remote-${hex(instanceId).slice(-8)}.lotk.localhost`;
      const spec = whoamiSpec(host);
      const events: RuntimeEvent[] = [];
      const deployed = await remote.deploy(spec, {
        signal: AbortSignal.timeout(TIMEOUT),
        emit: event => events.push(event),
      });
      expect(deployed.healthy).toBe(true);
      expect(events.some(event => event.data?.step === "verify")).toBe(true);

      const ref = {
        instanceId,
        projectId: spec.project.id,
        environmentId: spec.environment.id,
        resourceId: spec.resource.id,
      };
      expect((await remote.status(ref)).state).toBe("running");
      const lines: LogLine[] = [];
      for await (const line of remote.logs(ref, { tail: 20 })) lines.push(line);
      expect(lines.length).toBeGreaterThan(0);
      const [probed] = await waitFor(
        () => remote.probeCertificates([host]),
        results => results[0]?.state === "active"
      );
      expect(probed?.issuer).toContain("Caddy Local Authority");

      await remote.restart(ref);
      await remote.stop(ref);
      expect((await remote.status(ref)).state).toBe("stopped");
      await remote.remove(ref, { volumes: "per-retention" });
      expect((await remote.status(ref)).state).toBe("missing");
      const report = await remote.reconcile(
        { instanceId, deployments: [], networks: [] },
        { signal: AbortSignal.timeout(TIMEOUT), emit: () => undefined }
      );
      expect(report.errors).toEqual([]);
    },
    TIMEOUT
  );

  test("refuses a caller without the control plane certificate", async () => {
    const outcome = await clientFetch(
      undefined,
      ca.caPem
    )(url(AGENT_PATHS.health)).then(
      response => response.status,
      () => "refused"
    );
    expect(outcome).toBe("refused");
    // A certificate of the instance CA with another subject never reaches a route.
    const stranger = await ca.issue("agent:node-lotk", "client");
    expect((await clientFetch(stranger, ca.caPem)(url(AGENT_PATHS.health))).status).toBe(403);
  });
});
