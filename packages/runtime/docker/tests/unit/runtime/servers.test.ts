import { beforeEach, describe, expect, test } from "bun:test";
import {
  AcornError,
  LABELS,
  LOCAL_SERVER_ID,
  acornLabels,
  type DeploymentSpec,
  type RuntimeAdapter,
} from "@neotamia/ntacorn-contracts";
import { createFakeEdge, testIds, type TestIds } from "@neotamia/ntacorn-test-utils";
import { createDockerRuntime } from "@/adapter";
import { createNetworkManager } from "@/network";
import type { ProbeRunner } from "@/probe";
import { createFakeCompose, fixtureEmitter, type FakeCompose } from "./support/compose";
import { createFakeEngine, type FakeEngine } from "./support/fake-engine";
import { recordingContext, refOf, whoamiSpec } from "./support/specs";

// Two servers of one instance on the same daemon (I25): each runtime only sees, reconciles and
// removes the objects of its own server.

const EDGE_A = "acorn-caddy-a";
const EDGE_B = "acorn-caddy-b";
const SERVER_A = Bun.randomUUIDv7();
const SERVER_B = Bun.randomUUIDv7();

let engine: FakeEngine;
let compose: FakeCompose;
let ids: TestIds;
let probeLabels: Record<string, string>[];

function runtimeFor(serverId: string | undefined, edge: string): RuntimeAdapter {
  const probes: ProbeRunner = {
    run: async ({ labels }) => {
      probeLabels.push(labels);
      return { exitCode: 0, output: "HTTP/1.1 200 OK" };
    },
  };
  return createDockerRuntime({
    instanceId: ids.instanceId,
    serverId,
    edge: createFakeEdge(edge),
    emitter: fixtureEmitter(),
    stateDir: "/nonexistent",
    engine,
    compose,
    probes,
    startupDelayMs: 0,
  });
}

beforeEach(() => {
  engine = createFakeEngine();
  compose = createFakeCompose(engine);
  ids = testIds();
  probeLabels = [];
  engine.addContainer({ Name: EDGE_A });
  engine.addContainer({ Name: EDGE_B });
});

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof AcornError ? error.code : String(error))
  );

/** A whoami spec of another environment, resource and project of the same instance. */
const otherSpec = (): DeploymentSpec =>
  whoamiSpec({
    ids: {
      ...ids,
      projectId: Bun.randomUUIDv7(),
      environmentId: Bun.randomUUIDv7(),
      resourceId: Bun.randomUUIDv7(),
    },
    resourceSlug: "api",
  });

const emptyState = (serverId?: string) => ({
  instanceId: ids.instanceId,
  deployments: [],
  networks: [],
  ...(serverId ? { serverId } : {}),
});

describe("server label (I25)", () => {
  test("labels services, networks, volumes and probes with the server", async () => {
    const a = runtimeFor(SERVER_A, EDGE_A);
    const spec = whoamiSpec({
      ids,
      healthCheck: { type: "http", path: "/", interval: "10ms" },
      volumes: [{ key: "data", retention: "retain", mountPath: "/data" }],
    });
    const { ctx } = recordingContext();
    await a.apply(spec, ctx);
    await a.verify(spec, ctx);

    expect(compose.files[0]?.services.web?.labels[LABELS.server]).toBe(SERVER_A);
    expect(engine.networks.get(spec.networks[0]?.name ?? "")?.Labels?.[LABELS.server]).toBe(SERVER_A);
    expect(engine.volumes.get(spec.volumes[0]?.name ?? "")?.Labels?.[LABELS.server]).toBe(SERVER_A);
    expect(probeLabels[0]?.[LABELS.server]).toBe(SERVER_A);
    // The caller's spec is not changed: its specHash never carries the label.
    expect(spec.services[0]?.labels[LABELS.server]).toBeUndefined();
  });

  test("does not see, stop or remove what another server runs", async () => {
    const a = runtimeFor(SERVER_A, EDGE_A);
    const b = runtimeFor(SERVER_B, EDGE_B);
    const spec = whoamiSpec({ ids, volumes: [{ key: "data", retention: "delete", mountPath: "/data" }] });
    await a.apply(spec, recordingContext().ctx);
    const ref = refOf(spec);

    expect((await b.status(ref)).state).toBe("missing");
    await b.stop(ref);
    await b.remove(ref, { volumes: "delete-all" });
    expect((await a.status(ref)).state).toBe("running");
    expect(engine.volumes.size).toBe(1);
    expect(engine.networks.has(spec.networks[0]?.name ?? "")).toBe(true);
  });

  test("a reconcile removes only the orphans of its own server", async () => {
    const a = runtimeFor(SERVER_A, EDGE_A);
    const b = runtimeFor(SERVER_B, EDGE_B);
    const onA = whoamiSpec({ ids });
    const onB = otherSpec();
    await a.apply(onA, recordingContext().ctx);
    await b.apply(onB, recordingContext().ctx);

    const report = await b.reconcile(emptyState(SERVER_B), recordingContext().ctx);
    expect(report.orphanProjectsRemoved).toEqual([onB.runtimeProject]);
    expect(report.networksRemoved).toEqual([onB.networks[0]?.name ?? ""]);
    expect((await a.status(refOf(onA))).state).toBe("running");
    expect(engine.networks.has(onA.networks[0]?.name ?? "")).toBe(true);
  });

  test("refuses the networks, volumes and Compose projects of another server", async () => {
    const a = runtimeFor(SERVER_A, EDGE_A);
    const b = runtimeFor(SERVER_B, EDGE_B);
    const spec = whoamiSpec({ ids, volumes: [{ key: "data", retention: "retain", mountPath: "/data" }] });
    await a.apply(spec, recordingContext().ctx);
    expect(await codeOf(b.apply({ ...spec, deploymentId: Bun.randomUUIDv7() }, recordingContext().ctx))).toBe(
      "NETWORK_OPERATION_FAILED"
    );

    const networks = createNetworkManager(engine, ids.instanceId, SERVER_B);
    expect(await networks.release(spec.networks[0]?.name ?? "", EDGE_B)).toEqual({ detached: false, removed: false });
    expect((await networks.listManaged()).map(network => network.Name)).toEqual([]);
  });

  test("refuses specs, references and desired states of another server", async () => {
    const a = runtimeFor(SERVER_A, EDGE_A);
    const spec = whoamiSpec({ ids });
    const foreign = { ...spec, services: spec.services.map(s => ({ ...s, labels: { [LABELS.server]: SERVER_B } })) };
    expect(await codeOf(a.apply(foreign, recordingContext().ctx))).toBe("VALIDATION_ERROR");
    expect(await codeOf(a.status({ ...refOf(spec), serverId: SERVER_B }))).toBe("VALIDATION_ERROR");
    expect(await codeOf(a.reconcile(emptyState(SERVER_B), recordingContext().ctx))).toBe("VALIDATION_ERROR");
    expect((await a.status({ ...refOf(spec), serverId: SERVER_A })).state).toBe("missing");
  });

  test("the local server keeps the objects created before M2, without a server label", async () => {
    const m1 = runtimeFor(undefined, EDGE_A);
    const spec = whoamiSpec({ ids });
    await m1.apply(spec, recordingContext().ctx);
    expect(compose.files[0]?.services.web?.labels[LABELS.server]).toBeUndefined();

    const remote = runtimeFor(SERVER_B, EDGE_B);
    expect((await remote.status(refOf(spec))).state).toBe("missing");
    const leftover = acornLabels({ instanceId: ids.instanceId, kind: "network", networkScope: "environment" });
    engine.networks.set("acorn-e-stale", { Id: "s", Name: "acorn-e-stale", Labels: leftover });
    expect((await remote.reconcile(emptyState(), recordingContext().ctx)).networksRemoved).toEqual([]);

    const local = runtimeFor(LOCAL_SERVER_ID, EDGE_A);
    expect((await local.status(refOf(spec))).state).toBe("running");
    // Its first apply relabels the services: Compose recreates them with the server label.
    await local.apply({ ...spec, deploymentId: Bun.randomUUIDv7() }, recordingContext().ctx);
    expect(compose.files[1]?.services.web?.labels[LABELS.server]).toBe(LOCAL_SERVER_ID);
    const report = await local.reconcile(emptyState(LOCAL_SERVER_ID), recordingContext().ctx);
    expect(report.networksRemoved).toContain("acorn-e-stale");
  });
});
