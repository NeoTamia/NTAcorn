import { describe, expect, test } from "bun:test";
import { LABELS, LOCAL_SERVER_ID, type Builder } from "@neotamia/ntacorn-contracts";
import { createRegistry } from "@neotamia/ntacorn-core";
import {
  TEST_ARTIFACT,
  createFakeBuilder,
  createFakeConfigEngine,
  createFakeContextPort,
  createFakeRuntime,
  createMemoryDeploymentStore,
  makeContext,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { bootstrap } from "@/bootstrap";
import { createLocalAgent } from "@/agent/local";
import { createLocalAgentRegistry } from "@/agent/registry";

function makeSpec() {
  const context = makeContext();
  const engine = createFakeConfigEngine();
  return engine.derive({
    config: engine.resolve(context).config,
    instanceId: context.instance.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: 1,
    project: { id: context.project.id, slug: context.project.slug },
    environment: { id: context.environment.id, slug: context.environment.slug, kind: context.environment.kind },
    resource: { id: context.resource.id, slug: context.resource.slug },
    artifact: TEST_ARTIFACT,
  });
}

describe("bootstrap", () => {
  test("registers every M1 plugin under its kind", () => {
    const platform = bootstrap({
      instanceId: testIds().instanceId,
      stateDir: "/tmp/acorn-test",
      store: createMemoryDeploymentStore(),
      context: createFakeContextPort(),
    });
    expect(platform.runtimes.kinds()).toEqual(["docker"]);
    expect(platform.edges.kinds()).toEqual(["caddy"]);
    expect(platform.builders.kinds()).toEqual(["dockerfile", "image"]);
    expect(platform.fetchers.kinds()).toEqual(["git"]);
    expect(platform.edges.get("caddy").containerName).toBe("acorn-caddy");
  });
});

describe("LocalAgent", () => {
  test("applies then verifies through the runtime, reporting the verify step", async () => {
    const runtime = createFakeRuntime();
    const agent = createLocalAgent(runtime);
    const events: string[] = [];
    const spec = { services: [{ key: "web" }], networks: [{ name: "acorn-e-x" }], volumes: [] } as never;
    const result = await agent.deploy(spec, {
      signal: new AbortController().signal,
      emit: event => events.push(String(event.data?.step)),
    });
    expect(result).toMatchObject({ healthy: true, networksCreated: ["acorn-e-x"] });
    expect(runtime.applied).toHaveLength(1);
    expect(events).toEqual(["verify"]);
    expect(await agent.health()).toEqual({ ok: true, runtime: "docker", serverId: LOCAL_SERVER_ID });
  });

  test("passes reconcile to the runtime", async () => {
    const runtime = createFakeRuntime();
    const desired = { instanceId: testIds().instanceId, deployments: [], networks: [], partial: true };
    const report = await createLocalAgent(runtime).reconcile(desired, {
      signal: new AbortController().signal,
      emit: () => undefined,
    });
    expect(report.errors).toEqual([]);
    expect(runtime.reconciled).toEqual([desired]);
  });

  test("labels what it applies with the local server, without changing the stored spec (I25)", async () => {
    const runtime = createFakeRuntime();
    const agent = createLocalAgent(runtime);
    const spec = makeSpec();
    await agent.deploy(spec, { signal: new AbortController().signal, emit: () => undefined });
    const [applied] = runtime.applied;
    expect(applied?.services[0]?.labels[LABELS.server]).toBe(LOCAL_SERVER_ID);
    expect(applied?.networks[0]?.labels[LABELS.server]).toBe(LOCAL_SERVER_ID);
    expect(spec.services[0]?.labels[LABELS.server]).toBeUndefined();
  });

  test("builds with the local builders and refuses a type without one", async () => {
    const builders = createRegistry<Builder>("builders");
    const image = createFakeBuilder("image");
    builders.register("image", image);
    const agent = createLocalAgent(createFakeRuntime(), { builders });
    const request = {
      ...testIds(),
      deploymentId: Bun.randomUUIDv7(),
      build: { type: "image", image: "traefik/whoami" } as const,
    };
    const ctx = { signal: new AbortController().signal, log: { write: () => undefined } };
    expect(await agent.build(request, ctx)).toEqual(TEST_ARTIFACT);
    expect(image.requests).toEqual([request]);
    await expect(agent.build({ ...request, build: { type: "dockerfile" } }, ctx)).rejects.toMatchObject({
      code: "UNSUPPORTED_BUILD_TYPE",
    });
  });

  test("reports every certificate as pending until probes exist", async () => {
    const agent = createLocalAgent(createFakeRuntime());
    const results = await agent.probeCertificates(["a.ntacorn.localhost"]);
    expect(results).toMatchObject([{ host: "a.ntacorn.localhost", state: "pending" }]);
  });
});

describe("provisional AgentRegistry", () => {
  test("sends every environment to the local agent and knows no other server", async () => {
    const local = createLocalAgent(createFakeRuntime());
    const registry = createLocalAgentRegistry(local);
    expect(await registry.forEnvironment(Bun.randomUUIDv7())).toBe(local);
    expect(registry.forServer(LOCAL_SERVER_ID)).toBe(local);
    expect(() => registry.forServer(Bun.randomUUIDv7())).toThrow(
      expect.objectContaining({ code: "SERVER_NOT_FOUND" }) as never
    );
  });
});
