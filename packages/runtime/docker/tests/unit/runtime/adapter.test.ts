import { beforeEach, describe, expect, test } from "bun:test";
import { AcornError, LABELS, acornLabels, type RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import { createDockerRuntime } from "@/adapter";
import type { ProbeRunner } from "@/probe";
import { createFakeCompose, fixtureEmitter, type FakeCompose } from "./support/compose";
import { createFakeEngine, type FakeEngine } from "./support/fake-engine";
import { recordingContext, refOf, whoamiSpec } from "./support/specs";
import { createFakeEdge, testIds, type TestIds } from "@neotamia/ntacorn-test-utils";

const EDGE = "acorn-caddy-unit";

let engine: FakeEngine;
let compose: FakeCompose;
let ids: TestIds;
let runtime: RuntimeAdapter;
let probeCalls: string[][];

beforeEach(() => {
  engine = createFakeEngine();
  compose = createFakeCompose(engine);
  ids = testIds();
  probeCalls = [];
  const probes: ProbeRunner = {
    run: async ({ command }) => {
      probeCalls.push(command);
      return { exitCode: 0, output: "HTTP/1.1 200 OK" };
    },
  };
  runtime = createDockerRuntime({
    instanceId: ids.instanceId,
    edge: createFakeEdge(EDGE),
    emitter: fixtureEmitter(),
    stateDir: "/nonexistent",
    engine,
    compose,
    probes,
    startupDelayMs: 0,
  });
  engine.addContainer({ Name: EDGE });
});

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof AcornError ? error.code : String(error))
  );

describe("apply", () => {
  test("refuses an image that carries edge labels, before it runs (security review)", async () => {
    const spec = whoamiSpec({ ids, exposed: false });
    const image = spec.services[0]?.image.ref ?? "";
    engine.images.add(image);
    engine.imageLabels.set(image, { caddy: "evil.example", "caddy.reverse_proxy": "unix//var/run/docker.sock" });
    const { ctx } = recordingContext();
    expect(await codeOf(runtime.apply(spec, ctx))).toBe("EDGE_LABEL_CONFLICT");
    expect(compose.files).toHaveLength(0);
  });

  test("removes the containers that inherited edge labels from an image pulled by Compose", async () => {
    const spec = whoamiSpec({ ids });
    const image = spec.services[0]?.image.ref ?? "";
    // Absent before the apply: Compose pulls it, and the container inherits its labels.
    engine.imageLabels.set(image, { caddy_1: "evil.example", "caddy_1.reverse_proxy": "unix//var/run/docker.sock" });
    const { ctx } = recordingContext();
    expect(await codeOf(runtime.apply(spec, ctx))).toBe("EDGE_LABEL_CONFLICT");
    const left = [...engine.containers.values()].filter(
      container => container.Labels["com.docker.compose.project"] === spec.runtimeProject
    );
    expect(left).toEqual([]);
  });

  test("refuses custom edge labels the edge's Caddy cannot load, before Compose (NTA-119)", async () => {
    const checked: Record<string, string>[] = [];
    const checking = createDockerRuntime({
      instanceId: ids.instanceId,
      edge: createFakeEdge(EDGE),
      emitter: fixtureEmitter(),
      stateDir: "/nonexistent",
      engine,
      compose,
      startupDelayMs: 0,
      edgeLabelCheck: async labels => {
        checked.push({ ...labels });
        return [{ path: "/customLabels", code: "EDGE_LABEL_CONFLICT", message: "bad regexp" }];
      },
    });
    const plain = whoamiSpec({ ids });
    // Without custom labels, the generated labels are not checked.
    await checking.apply(plain, recordingContext().ctx);
    expect(checked).toHaveLength(0);
    const files = compose.files.length;

    const spec = whoamiSpec({ ids, revision: 2 });
    const service = spec.services[0];
    if (!service?.edge) throw new Error("whoami is exposed");
    service.edge.customLabels = { "caddy.@bad.path_regexp": "(", "caddy.respond": "@bad 403" };
    const refused = await checking.apply(spec, recordingContext().ctx).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AcornError);
    expect(refused).toMatchObject({ code: "EDGE_LABEL_CONFLICT", details: { service: service.key } });
    expect((refused as AcornError).message).toContain("bad regexp");
    expect(checked).toHaveLength(1);
    expect(compose.files).toHaveLength(files);
  });

  test("creates networks and volumes, attaches the edge and starts the services", async () => {
    const spec = whoamiSpec({ ids, volumes: [{ key: "data", retention: "retain", mountPath: "/data" }] });
    const network = spec.networks[0]?.name ?? "";
    const { ctx, events } = recordingContext();
    const result = await runtime.apply(spec, ctx);

    expect(result.networksCreated).toEqual([network]);
    expect(result.edgeAttached).toEqual([network]);
    expect(result.containers).toHaveLength(1);
    expect(engine.volumes.get(spec.volumes[0]?.name ?? "")?.Labels).toMatchObject({
      [LABELS.managed]: "true",
      [LABELS.instance]: ids.instanceId,
      [LABELS.resource]: ids.resourceId,
      [LABELS.volumeRetention]: "retain",
    });
    expect(compose.files[0]?.services.web?.labels["test.route"]).toContain("->80");
    expect(events.filter(event => event.type === "step").map(event => event.message)).toContain(`Attaching ${EDGE}`);
  });

  test("is idempotent", async () => {
    const spec = whoamiSpec({ ids });
    const { ctx } = recordingContext();
    const first = await runtime.apply(spec, ctx);
    const second = await runtime.apply(spec, ctx);
    expect(second).toEqual({ networksCreated: [], edgeAttached: [], containers: first.containers });
  });

  test("does not attach the edge to an unexposed resource", async () => {
    engine.containers.clear();
    const { ctx } = recordingContext();
    const result = await runtime.apply(whoamiSpec({ ids, exposed: false }), ctx);
    expect(result.edgeAttached).toEqual([]);
  });

  test("fails with EDGE_UNAVAILABLE when an exposed resource has no edge", async () => {
    engine.containers.clear();
    const { ctx } = recordingContext();
    expect(await codeOf(runtime.apply(whoamiSpec({ ids }), ctx))).toBe("EDGE_UNAVAILABLE");
    expect(compose.files).toHaveLength(0);
  });

  test("refuses a spec of another instance, and secrets it was not given", async () => {
    const { ctx } = recordingContext();
    expect(await codeOf(runtime.apply(whoamiSpec({ ids: { ...ids, instanceId: Bun.randomUUIDv7() } }), ctx))).toBe(
      "VALIDATION_ERROR"
    );
    const spec = whoamiSpec({ ids });
    spec.services[0]?.env.push({ name: "TOKEN", secretRef: { provider: "vault", key: "token" } });
    expect(await codeOf(runtime.apply(spec, ctx))).toBe("SECRET_NOT_FOUND");
  });

  test("refuses a volume or a Compose project it does not manage (I13)", async () => {
    const { ctx } = recordingContext();
    const spec = whoamiSpec({ ids, volumes: [{ key: "data", retention: "retain", mountPath: "/data" }] });
    engine.volumes.set(spec.volumes[0]?.name ?? "", { Name: spec.volumes[0]?.name ?? "", Labels: {} });
    expect(await codeOf(runtime.apply(spec, ctx))).toBe("RUNTIME_APPLY_FAILED");

    engine.volumes.clear();
    engine.addContainer({ Name: "intruder", Labels: { "com.docker.compose.project": spec.runtimeProject } });
    expect(await codeOf(runtime.apply(spec, ctx))).toBe("RUNTIME_APPLY_FAILED");
    expect(compose.files).toHaveLength(0);
  });

  test("propagates Compose failures", async () => {
    compose.failWith = new AcornError("IMAGE_PULL_FAILED", "Could not pull");
    const { ctx } = recordingContext();
    expect(await codeOf(runtime.apply(whoamiSpec({ ids }), ctx))).toBe("IMAGE_PULL_FAILED");
  });

  test("migrates from environment to project scope and releases the source network", async () => {
    const { ctx } = recordingContext();
    const before = whoamiSpec({ ids, scope: "environment" });
    await runtime.apply(before, ctx);
    const source = before.networks[0]?.name ?? "";

    const after = whoamiSpec({ ids, scope: "project", revision: 2 });
    const target = after.networks[0]?.name ?? "";
    const result = await runtime.apply(after, ctx);
    expect(result.networksCreated).toEqual([target]);
    expect(engine.networks.has(source)).toBe(false);
    expect(engine.find(EDGE)?.networks.has(target)).toBe(true);
    expect(engine.find(EDGE)?.networks.has(source)).toBe(false);
  });

  test("keeps the source network while another resource still uses it", async () => {
    const { ctx } = recordingContext();
    const other = whoamiSpec({ ids: { ...ids, resourceId: Bun.randomUUIDv7() }, resourceSlug: "api" });
    await runtime.apply(other, ctx);
    await runtime.apply(whoamiSpec({ ids }), ctx);
    const source = other.networks[0]?.name ?? "";
    await runtime.apply(whoamiSpec({ ids, scope: "project", revision: 2 }), ctx);
    expect(engine.networks.has(source)).toBe(true);
  });
});

describe("verify", () => {
  test("probes http checks through the network alias", async () => {
    const spec = whoamiSpec({ ids, healthCheck: { type: "http", path: "/health", interval: "10ms" } });
    const { ctx } = recordingContext();
    await runtime.apply(spec, ctx);
    expect(await runtime.verify(spec, ctx)).toEqual({
      healthy: true,
      services: [{ service: "web", healthy: true, message: "HTTP 200" }],
    });
    expect(probeCalls[0]?.at(-1)).toBe("http://web.production:80/health");
  });

  test("uses Docker health for command checks and reports a missing container", async () => {
    const spec = whoamiSpec({ ids, healthCheck: { type: "command", command: ["true"] } });
    const { ctx } = recordingContext();
    expect((await runtime.verify(spec, ctx)).services[0]).toMatchObject({ healthy: false, message: "no container" });
    await runtime.apply(spec, ctx);
    expect((await runtime.verify(spec, ctx)).healthy).toBe(true);
  });
});

describe("lifecycle", () => {
  test("reports status, then stops, restarts and removes", async () => {
    const spec = whoamiSpec({
      ids,
      volumes: [
        { key: "keep", retention: "retain", mountPath: "/keep" },
        { key: "drop", retention: "delete", mountPath: "/drop" },
      ],
    });
    const ref = refOf(spec);
    const { ctx } = recordingContext();
    expect((await runtime.status(ref)).state).toBe("missing");
    await runtime.apply(spec, ctx);
    expect(await runtime.status(ref)).toMatchObject({
      state: "running",
      deploymentId: spec.deploymentId,
      revision: 1,
      services: [{ service: "web", state: "running", health: "none" }],
    });
    await runtime.stop(ref);
    expect((await runtime.status(ref)).state).toBe("stopped");
    await runtime.restart(ref);
    expect((await runtime.status(ref)).state).toBe("running");

    await runtime.remove(ref, { volumes: "per-retention" });
    expect((await runtime.status(ref)).state).toBe("missing");
    expect([...engine.volumes.keys()]).toEqual([spec.volumes[0]?.name ?? ""]);
    expect(engine.networks.size).toBe(0);
    expect(engine.find(EDGE)?.networks.size).toBe(0);
  });

  test("removes every volume with delete-all", async () => {
    const spec = whoamiSpec({ ids, volumes: [{ key: "keep", retention: "retain", mountPath: "/keep" }] });
    await runtime.apply(spec, recordingContext().ctx);
    await runtime.remove(refOf(spec), { volumes: "delete-all" });
    expect(engine.volumes.size).toBe(0);
  });

  test("refuses references of another instance", async () => {
    const ref = { ...refOf(whoamiSpec({ ids })), instanceId: Bun.randomUUIDv7() };
    expect(await codeOf(runtime.status(ref))).toBe("VALIDATION_ERROR");
    expect(await codeOf(runtime.remove(ref, { volumes: "delete-all" }))).toBe("VALIDATION_ERROR");
  });

  test("streams logs with the service name", async () => {
    const spec = whoamiSpec({ ids });
    await runtime.apply(spec, recordingContext().ctx);
    const container = [...engine.containers.values()].find(entry => entry.Name.endsWith("-web-1"));
    if (container) container.output = [{ stream: "stdout", line: "2026-12-25T06:00:00Z GET /" }];
    const lines = [];
    for await (const line of runtime.logs(refOf(spec), {})) lines.push(line);
    expect(lines).toEqual([{ at: "2026-12-25T06:00:00.000Z", stream: "stdout", service: "web", line: "GET /" }]);
  });
});

describe("reconcile", () => {
  test("recreates missing networks, repairs the edge and removes orphans", async () => {
    const { ctx } = recordingContext();
    const spec = whoamiSpec({ ids });
    const network = spec.networks[0]?.name ?? "";
    await runtime.apply(spec, ctx);
    const orphan = whoamiSpec({
      ids: { ...ids, resourceId: Bun.randomUUIDv7() },
      resourceSlug: "old",
      scope: "project",
    });
    await runtime.apply(orphan, ctx);
    await engine.disconnectNetwork(network, EDGE);
    const leftover = acornLabels({ instanceId: ids.instanceId, kind: "network", networkScope: "environment" });
    engine.networks.set("acorn-e-stale", { Id: "s", Name: "acorn-e-stale", Labels: leftover });
    engine.networks.set("foreign", { Id: "f", Name: "foreign", Labels: {} });

    const report = await runtime.reconcile(
      { instanceId: ids.instanceId, deployments: [spec], networks: [{ name: network, edge: true }] },
      ctx
    );
    expect(report).toEqual({
      networksCreated: [],
      networksRemoved: expect.arrayContaining(["acorn-e-stale", orphan.networks[0]?.name ?? ""]),
      edgeAttached: [network],
      edgeDetached: [orphan.networks[0]?.name ?? ""],
      orphanProjectsRemoved: [orphan.runtimeProject],
      errors: [],
    });
    expect(engine.networks.has("foreign")).toBe(true);

    engine.networks.delete(network);
    const again = await runtime.reconcile(
      { instanceId: ids.instanceId, deployments: [spec], networks: [{ name: network, edge: true }] },
      ctx
    );
    expect(again.networksCreated).toEqual([network]);
  });

  test("a partial desired state repairs but removes and detaches nothing", async () => {
    const { ctx, events } = recordingContext();
    const spec = whoamiSpec({ ids });
    const network = spec.networks[0]?.name ?? "";
    await runtime.apply(spec, ctx);
    const unread = whoamiSpec({ ids: { ...ids, resourceId: Bun.randomUUIDv7() }, resourceSlug: "unread" });
    await runtime.apply(unread, ctx);
    await engine.disconnectNetwork(network, EDGE);
    const leftover = acornLabels({ instanceId: ids.instanceId, kind: "network", networkScope: "environment" });
    engine.networks.set("acorn-e-stale", { Id: "s", Name: "acorn-e-stale", Labels: leftover });

    const report = await runtime.reconcile(
      { instanceId: ids.instanceId, deployments: [spec], networks: [{ name: network, edge: false }], partial: true },
      ctx
    );
    expect(report).toEqual({
      networksCreated: [],
      networksRemoved: [],
      edgeAttached: [network],
      edgeDetached: [],
      orphanProjectsRemoved: [],
      errors: [],
    });
    expect(engine.networks.has("acorn-e-stale")).toBe(true);
    expect((await runtime.status(refOf(unread))).state).not.toBe("missing");
    expect(events.some(event => event.type === "warning")).toBe(true);
  });

  test("reports an unavailable edge without stopping", async () => {
    engine.containers.clear();
    const spec = whoamiSpec({ ids });
    const report = await runtime.reconcile(
      { instanceId: ids.instanceId, deployments: [spec], networks: [] },
      recordingContext().ctx
    );
    expect(report.errors.map(error => error.code)).toEqual(["EDGE_UNAVAILABLE"]);
    expect(report.networksCreated).toEqual([spec.networks[0]?.name ?? ""]);
  });
});
