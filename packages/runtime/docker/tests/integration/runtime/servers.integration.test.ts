import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, acornLabels, isManagedBy, type RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import { createFakeEdge, testIds } from "@neotamia/ntacorn-test-utils";
import { createDockerRuntime } from "@/adapter";
import { createEngineClient, type EngineClient } from "@/engine";
import { PROBE_IMAGE } from "@/probe";
import { fixtureEmitter } from "../../unit/runtime/support/compose";
import { recordingContext, refOf, whoamiSpec } from "../../unit/runtime/support/specs";

// Two agents of one instance on one real daemon (I25): runtimes with different server ids never
// touch each other's containers, networks or volumes. A random instanceId, private edge stand-ins
// and everything carrying the instance label removed in afterAll.

const docker = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const TIMEOUT = 180_000;

const ids = testIds();
const instanceId = ids.instanceId;
const suffix = instanceId.replaceAll("-", "").slice(-12);
const servers = [
  { serverId: Bun.randomUUIDv7(), edge: `acorn-caddy-it-a-${suffix}` },
  { serverId: Bun.randomUUIDv7(), edge: `acorn-caddy-it-b-${suffix}` },
] as const;
let engine: EngineClient;
let stateDir: string;
let runtimes: RuntimeAdapter[] = [];

async function cleanup(): Promise<void> {
  const label = [`${LABELS.instance}=${instanceId}`];
  for (const container of await engine.listContainers({ all: true, filters: { label } }))
    await engine.removeContainer(container.Id, { force: true }).catch(() => undefined);
  for (const network of await engine.listNetworks({ label }))
    if (isManagedBy(network.Labels ?? undefined, instanceId))
      await engine.removeNetwork(network.Name).catch(() => undefined);
  for (const volume of await engine.listVolumes({ label }))
    if (isManagedBy(volume.Labels ?? undefined, instanceId))
      await engine.removeVolume(volume.Name).catch(() => undefined);
}

beforeAll(async () => {
  if (!docker) return;
  engine = createEngineClient();
  stateDir = await mkdtemp(join(tmpdir(), "acorn-runtime-servers-"));
  if (!(await engine.inspectImage(PROBE_IMAGE))) await engine.pullImage(PROBE_IMAGE);
  runtimes = [];
  for (const server of servers) {
    // Stand-in for each node's acorn-caddy: any running container the runtime can attach.
    await engine.createContainer(server.edge, {
      Image: PROBE_IMAGE,
      Cmd: ["sleep", "3600"],
      Labels: acornLabels({ instanceId, kind: "edge", serverId: server.serverId }),
    });
    await engine.startContainer(server.edge);
    runtimes.push(
      createDockerRuntime({
        instanceId,
        serverId: server.serverId,
        edge: createFakeEdge(server.edge),
        emitter: fixtureEmitter(),
        stateDir: join(stateDir, server.serverId),
        startupDelayMs: 1000,
      })
    );
  }
}, TIMEOUT);

afterAll(async () => {
  if (!docker) return;
  await cleanup();
  await rm(stateDir, { recursive: true, force: true });
}, TIMEOUT);

describe.skipIf(!docker)("two servers on one daemon (I25)", () => {
  test(
    "each runtime reconciles and removes only what its server runs",
    async () => {
      const [a, b] = runtimes as [RuntimeAdapter, RuntimeAdapter];
      const onA = whoamiSpec({
        ids: { ...ids, resourceId: Bun.randomUUIDv7() },
        volumes: [{ key: "data", retention: "delete", mountPath: "/data" }],
      });
      const onB = whoamiSpec({
        ids: { ...ids, environmentId: Bun.randomUUIDv7(), resourceId: Bun.randomUUIDv7() },
        environmentSlug: "staging",
      });
      await a.apply(onA, recordingContext().ctx);
      await b.apply(onB, recordingContext().ctx);
      const containerA = await engine.inspectContainer(`${onA.runtimeProject}-web-1`);
      expect(containerA?.Config.Labels?.[LABELS.server]).toBe(servers[0].serverId);

      // B wants nothing: it removes its own project and network, never A's.
      const report = await b.reconcile(
        { instanceId, serverId: servers[1].serverId, deployments: [], networks: [] },
        recordingContext().ctx
      );
      expect(report.orphanProjectsRemoved).toEqual([onB.runtimeProject]);
      expect(report.networksRemoved).toEqual([onB.networks[0]?.name ?? ""]);
      expect(report.errors).toEqual([]);
      expect((await a.status(refOf(onA))).state).toBe("running");

      // B cannot remove A's resource, nor see it.
      await b.remove(refOf(onA), { volumes: "delete-all" });
      expect((await b.status(refOf(onA))).state).toBe("missing");
      expect((await a.status(refOf(onA))).state).toBe("running");
      expect(await engine.inspectVolume(onA.volumes[0]?.name ?? "")).not.toBeNull();

      // A reconciling its own state keeps everything.
      const kept = await a.reconcile(
        { instanceId, serverId: servers[0].serverId, deployments: [onA], networks: [] },
        recordingContext().ctx
      );
      expect(kept.orphanProjectsRemoved).toEqual([]);
      await a.remove(refOf(onA), { volumes: "per-retention" });
      expect((await a.status(refOf(onA))).state).toBe("missing");
      expect(await engine.inspectVolume(onA.volumes[0]?.name ?? "")).toBeNull();
    },
    TIMEOUT
  );
});
