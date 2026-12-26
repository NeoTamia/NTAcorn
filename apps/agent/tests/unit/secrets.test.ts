import { afterEach, describe, expect, test } from "bun:test";
import { secretRefsOf, type OperationEvent, type StartOperationBody } from "@neotamia/ntacorn-contracts";
import {
  createFakeRuntime,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { createOperationManager, type OperationManager } from "@/operations";
import { createOperationRunner } from "@/operations/runner";

// M5-A on the agent: the secrets of a deploy operation reach the runtime as its resolver, in memory,
// and never the journal the control plane reads back.

let manager: OperationManager | undefined;
afterEach(() => manager?.close());

function deployWithSecrets(): StartOperationBody {
  const ids = testIds();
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
  spec.secrets = [
    { key: "API_KEY", secretRef: { provider: "vault-1", key: "api" }, target: { kind: "file", path: "/etc/api" } },
  ];
  spec.services[0]!.secrets = ["API_KEY"];
  return {
    kind: "deploy",
    idempotencyKey: `${spec.deploymentId}:deploy`,
    deploy: { spec, secrets: [{ key: "API_KEY", value: "delivered-value-1" }] },
  };
}

describe("deploy.secrets on the agent (M5-A)", () => {
  test("resolves the spec's references to the delivered values, and journals none of them", async () => {
    const runtime = createFakeRuntime();
    const resolved: string[] = [];
    const apply = runtime.apply.bind(runtime);
    runtime.apply = async (spec, ctx) => {
      for (const { ref } of secretRefsOf(spec)) resolved.push((await ctx.resolveSecret?.resolve(ref)) ?? "none");
      return apply(spec, ctx);
    };
    manager = createOperationManager({
      run: createOperationRunner({ runtime, builders: new Map(), fetcherFor: () => ({}) as never, stateDir: "/x" }),
    });
    const body = deployWithSecrets();
    const { operationId } = await manager.start(body);
    const entries: OperationEvent[] = [];
    for await (const entry of manager.events(operationId, undefined, new AbortController().signal)) entries.push(entry);
    expect(entries.at(-1)?.type).toBe("result");
    expect(resolved).toEqual(["delivered-value-1"]);
    expect(JSON.stringify(entries)).not.toContain("delivered-value-1");
  });
});
