import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcornError,
  LABELS,
  acornLabels,
  isManagedBy,
  type DeploymentSpec,
  type RuntimeAdapter,
} from "@neotamia/ntacorn-contracts";
import { createDockerRuntime } from "@/adapter";
import { createEngineClient, type EngineClient } from "@/engine";
import { PROBE_IMAGE, createProbeRunner, probeCommand, probeOutcome } from "@/probe";
import { fixtureEmitter } from "../../unit/runtime/support/compose";
import { recordingContext, refOf, whoamiSpec } from "../../unit/runtime/support/specs";
import { createFakeEdge, testIds } from "../../unit/runtime/support/test-utils";

// Real Docker daemon, shared with the other lots: a random instanceId, a private edge container,
// nothing published on the host, and everything carrying the instance label removed in afterAll.

const docker = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const TIMEOUT = 180_000;

const ids = testIds();
const instanceId = ids.instanceId;
const edgeName = `acorn-caddy-it-${instanceId.replaceAll("-", "").slice(-12)}`;
const unmanaged: string[] = [];
let engine: EngineClient;
let runtime: RuntimeAdapter;
let stateDir: string;

const sibling = (overrides: Partial<typeof ids>) => ({ ...ids, ...overrides });
const networkOf = (spec: DeploymentSpec) => spec.networks[0]?.name ?? "";

/** One probe from `network` to `url`, as a neighbour container would see it. */
async function reach(network: string, host: string): Promise<boolean> {
  const probes = createProbeRunner(engine);
  const check = { type: "http" as const, path: "/" };
  const attempt = await probes.run({
    network,
    command: probeCommand(check, host, 80, 3000),
    labels: acornLabels({ instanceId, kind: "service" }),
    timeoutMs: 3000,
    signal: new AbortController().signal,
  });
  return probeOutcome(check, attempt.exitCode, attempt.output).ok;
}

async function edgeNetworks(): Promise<string[]> {
  return Object.keys((await engine.inspectContainer(edgeName))?.NetworkSettings.Networks ?? {});
}

async function cleanup(): Promise<void> {
  const label = [`${LABELS.instance}=${instanceId}`];
  for (const container of await engine.listContainers({ all: true, filters: { label } }))
    await engine.removeContainer(container.Id, { force: true }).catch(() => undefined);
  await engine.removeContainer(edgeName, { force: true }).catch(() => undefined);
  for (const network of await engine.listNetworks({ label }))
    if (isManagedBy(network.Labels ?? undefined, instanceId))
      await engine.removeNetwork(network.Name).catch(() => undefined);
  for (const name of unmanaged) await engine.removeNetwork(name).catch(() => undefined);
  for (const volume of await engine.listVolumes({ label }))
    if (isManagedBy(volume.Labels ?? undefined, instanceId))
      await engine.removeVolume(volume.Name).catch(() => undefined);
}

beforeAll(async () => {
  if (!docker) return;
  engine = createEngineClient();
  stateDir = await mkdtemp(join(tmpdir(), "acorn-runtime-"));
  if (!(await engine.inspectImage(PROBE_IMAGE))) await engine.pullImage(PROBE_IMAGE);
  // Stand-in for acorn-caddy: any running container the runtime can attach to networks.
  await engine.createContainer(edgeName, {
    Image: PROBE_IMAGE,
    Cmd: ["sleep", "3600"],
    Labels: acornLabels({ instanceId, kind: "edge" }),
  });
  await engine.startContainer(edgeName);
  runtime = createDockerRuntime({
    instanceId,
    edge: createFakeEdge(edgeName),
    emitter: fixtureEmitter(),
    stateDir,
    startupDelayMs: 1000,
  });
}, TIMEOUT);

afterAll(async () => {
  if (!docker) return;
  await cleanup();
  await rm(stateDir, { recursive: true, force: true });
}, TIMEOUT);

describe.skipIf(!docker)("docker runtime", () => {
  test(
    "isolates environments in environment scope, joins them in project scope",
    async () => {
      const { ctx } = recordingContext();
      const staging = sibling({ environmentId: Bun.randomUUIDv7(), resourceId: Bun.randomUUIDv7() });
      const production = sibling({ resourceId: Bun.randomUUIDv7() });
      const specs = [
        whoamiSpec({ ids: production, exposed: false }),
        whoamiSpec({ ids: staging, exposed: false, environmentSlug: "staging" }),
      ];
      for (const spec of specs) await runtime.apply(spec, ctx);
      const [productionNetwork, stagingNetwork] = specs.map(networkOf);
      expect(productionNetwork).not.toBe(stagingNetwork);
      expect(await reach(productionNetwork ?? "", "web.production")).toBe(true);
      expect(await reach(productionNetwork ?? "", "web.staging")).toBe(false);

      const migrated = [
        whoamiSpec({ ids: production, exposed: false, scope: "project", revision: 2 }),
        whoamiSpec({ ids: staging, exposed: false, environmentSlug: "staging", scope: "project", revision: 2 }),
      ];
      for (const spec of migrated) await runtime.apply(spec, ctx);
      const shared = networkOf(migrated[0] as DeploymentSpec);
      expect(networkOf(migrated[1] as DeploymentSpec)).toBe(shared);
      expect(await reach(shared, "web.staging")).toBe(true);
      expect(await reach(shared, "web.production")).toBe(true);
      expect(await engine.inspectNetwork(productionNetwork ?? "")).toBeNull();
      expect(await engine.inspectNetwork(stagingNetwork ?? "")).toBeNull();

      for (const spec of migrated) await runtime.remove(refOf(spec), { volumes: "delete-all" });
      expect(await engine.inspectNetwork(shared)).toBeNull();
    },
    TIMEOUT
  );

  test(
    "attaches and detaches the edge idempotently, verifies and streams logs",
    async () => {
      const { ctx } = recordingContext();
      const spec = whoamiSpec({
        ids: sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() }),
        healthCheck: { type: "http", path: "/health", interval: "500ms", startPeriod: "5s" },
      });
      const network = networkOf(spec);
      const first = await runtime.apply(spec, ctx);
      expect(first.networksCreated).toEqual([network]);
      expect(first.edgeAttached).toEqual([network]);
      expect(first.containers[0]?.containerId).toMatch(/^[0-9a-f]{64}$/);
      const second = await runtime.apply(spec, ctx);
      expect(second).toEqual({ networksCreated: [], edgeAttached: [], containers: first.containers });
      expect(await edgeNetworks()).toContain(network);

      expect(await runtime.verify(spec, ctx)).toMatchObject({ healthy: true });
      expect(await runtime.status(refOf(spec))).toMatchObject({ state: "running", deploymentId: spec.deploymentId });
      const lines = [];
      for await (const line of runtime.logs(refOf(spec), { tail: 20 })) lines.push(line);
      expect(lines.some(line => line.service === "web")).toBe(true);

      await runtime.remove(refOf(spec), { volumes: "delete-all" });
      await runtime.remove(refOf(spec), { volumes: "delete-all" });
      expect(await edgeNetworks()).not.toContain(network);
      expect(await engine.inspectNetwork(network)).toBeNull();
      expect((await runtime.status(refOf(spec))).state).toBe("missing");
    },
    TIMEOUT
  );

  test(
    "reports an unhealthy service",
    async () => {
      const { ctx } = recordingContext();
      const spec = whoamiSpec({
        ids: sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() }),
        exposed: false,
        healthCheck: { type: "http", path: "/", expectStatus: 418, interval: "200ms", startPeriod: "0s", retries: 1 },
      });
      await runtime.apply(spec, ctx);
      const result = await runtime.verify(spec, ctx);
      expect(result).toEqual({ healthy: false, services: [{ service: "web", healthy: false, message: "HTTP 200" }] });
      await runtime.remove(refOf(spec), { volumes: "delete-all" });
    },
    TIMEOUT
  );

  test(
    "completes a scope migration interrupted before compose up",
    async () => {
      const resource = sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() });
      const before = whoamiSpec({ ids: resource });
      await runtime.apply(before, recordingContext().ctx);
      const source = networkOf(before);

      const after = whoamiSpec({ ids: resource, scope: "project", revision: 2 });
      const target = networkOf(after);
      const controller = new AbortController();
      const interrupted = {
        signal: controller.signal,
        emit: (event: { data?: Record<string, unknown> }) => {
          if (event.data?.step === "compose") controller.abort(new AcornError("INTERRUPTED", "worker stopped"));
        },
      };
      await expect(runtime.apply(after, interrupted)).rejects.toThrow("worker stopped");
      // Half done: the target exists with the edge, the containers still run on the source.
      expect(await edgeNetworks()).toEqual(expect.arrayContaining([source, target]));
      expect((await runtime.status(refOf(after))).state).toBe("running");

      const resumed = await runtime.apply(after, recordingContext().ctx);
      expect(resumed.networksCreated).toEqual([]);
      expect(await engine.inspectNetwork(source)).toBeNull();
      expect(await edgeNetworks()).toContain(target);
      expect(await edgeNetworks()).not.toContain(source);
      await runtime.remove(refOf(after), { volumes: "delete-all" });
    },
    TIMEOUT
  );

  test(
    "reconcile repairs an edge detached by hand and removes orphans",
    async () => {
      const { ctx } = recordingContext();
      const spec = whoamiSpec({ ids: sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() }) });
      const orphan = whoamiSpec({
        ids: sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() }),
        resourceSlug: "old",
        exposed: false,
      });
      await runtime.apply(spec, ctx);
      await runtime.apply(orphan, ctx);
      const network = networkOf(spec);
      await engine.disconnectNetwork(network, edgeName);
      expect(await edgeNetworks()).not.toContain(network);

      const report = await runtime.reconcile(
        { instanceId, deployments: [spec], networks: [{ name: network, edge: true }] },
        ctx
      );
      expect(report.edgeAttached).toEqual([network]);
      expect(report.orphanProjectsRemoved).toEqual([orphan.runtimeProject]);
      expect(report.networksRemoved).toContain(networkOf(orphan));
      expect(report.errors).toEqual([]);
      expect(await edgeNetworks()).toContain(network);
      expect((await runtime.status(refOf(orphan))).state).toBe("missing");
      await runtime.remove(refOf(spec), { volumes: "delete-all" });
    },
    TIMEOUT
  );

  test(
    "remove keeps a retain volume and drops a delete one",
    async () => {
      const spec = whoamiSpec({
        ids: sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() }),
        exposed: false,
        volumes: [
          { key: "keep", retention: "retain", mountPath: "/keep" },
          { key: "drop", retention: "delete", mountPath: "/drop" },
        ],
      });
      await runtime.apply(spec, recordingContext().ctx);
      const [keep, drop] = spec.volumes.map(volume => volume.name);
      await runtime.remove(refOf(spec), { volumes: "per-retention" });
      expect(await engine.inspectVolume(keep ?? "")).not.toBeNull();
      expect(await engine.inspectVolume(drop ?? "")).toBeNull();
    },
    TIMEOUT
  );

  test(
    "refuses to touch a network without the instance labels (I13)",
    async () => {
      const spec = whoamiSpec({
        ids: sibling({ resourceId: Bun.randomUUIDv7(), environmentId: Bun.randomUUIDv7() }),
        exposed: false,
      });
      const network = networkOf(spec);
      unmanaged.push(network);
      await engine.createNetwork({ Name: network, Labels: { "test.owner": "someone-else" } });

      const error = await runtime.apply(spec, recordingContext().ctx).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AcornError);
      expect(error).toMatchObject({ code: "NETWORK_OPERATION_FAILED" });
      const report = await runtime.reconcile({ instanceId, deployments: [], networks: [] }, recordingContext().ctx);
      expect(report.networksRemoved).not.toContain(network);
      expect((await engine.inspectNetwork(network))?.Labels).toEqual({ "test.owner": "someone-else" });
    },
    TIMEOUT
  );
});
