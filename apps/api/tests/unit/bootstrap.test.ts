import { describe, expect, test } from "bun:test";
import {
  createFakeContextPort,
  createFakeRuntime,
  createMemoryDeploymentStore,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { bootstrap } from "@/bootstrap";
import { createLocalAgent } from "@/agent/local";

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
    const spec = { services: [{ key: "web" }], networks: [{ name: "acorn-e-x" }] } as never;
    const result = await agent.deploy(spec, {
      signal: new AbortController().signal,
      emit: event => events.push(String(event.data?.step)),
    });
    expect(result).toMatchObject({ healthy: true, networksCreated: ["acorn-e-x"] });
    expect(runtime.applied).toHaveLength(1);
    expect(events).toEqual(["verify"]);
    expect(await agent.health()).toEqual({ ok: true, runtime: "docker" });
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
});
