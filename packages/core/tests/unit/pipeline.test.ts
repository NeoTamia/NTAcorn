import { describe, expect, test } from "bun:test";
import {
  AcornError,
  type AcornEvent,
  type DeploymentRecord,
  type DeploymentStatus,
  type ErrorCode,
  type GitSource,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import {
  createFakeAgent,
  createFakeAgentRegistry,
  createFakeBuilder,
  createFakeConfigEngine,
  createFakeContextPort,
  createFakeFetcher,
  createFakeWorkspace,
  createMemoryDeploymentStore,
  makeContext,
  untilAborted,
  WHOAMI,
} from "@neotamia/ntacorn-test-utils";
import { createDeploymentPipeline, createEventBus, type PipelineDependencies } from "@/index";

const GIT_APP: ResourceSpec = {
  type: "application",
  source: { kind: "git", repository: { url: "https://github.com/acme/api.git", ref: "main" } },
  ports: [{ name: "http", containerPort: 3000, protocol: "http" }],
  exposure: { http: { port: 3000 } },
};

function setup(spec: ResourceSpec = WHOAMI, overrides: Partial<PipelineDependencies> = {}) {
  const context = makeContext({ spec });
  const store = createMemoryDeploymentStore();
  const contexts = createFakeContextPort(context);
  const imageBuilder = createFakeBuilder("image");
  const dockerfileBuilder = createFakeBuilder("dockerfile", {
    imageRef: `acorn.local/test:1`,
    imageDigest: `sha256:${"1".repeat(64)}`,
  });
  // The agent of the local server builds with the builders, like the LocalAgent.
  const agent = createFakeAgent(undefined, { builders: { image: imageBuilder, dockerfile: dockerfileBuilder } });
  const agents = createFakeAgentRegistry(agent);
  const fetcher = createFakeFetcher();
  const workspace = createFakeWorkspace();
  const bus = createEventBus();
  const published: AcornEvent[] = [];
  for (const name of ["deployment.status_changed", "deployment.succeeded", "deployment.failed"] as const)
    bus.on(name, payload => {
      published.push({ name, payload } as AcornEvent);
    });
  const pipeline = createDeploymentPipeline({
    store,
    context: contexts,
    agents,
    fetcher,
    workspace,
    bus,
    config: createFakeConfigEngine(),
    ...overrides,
  });
  const enqueue = (extra: Partial<Parameters<typeof store.enqueue>[0]> = {}) =>
    store.enqueue({
      resourceId: context.resource.id,
      trigger: "cli",
      triggeredBy: "admin",
      sourceRef:
        spec.type === "application" && spec.source.kind === "git"
          ? { kind: "git", url: spec.source.repository.url }
          : { kind: "image", image: "traefik/whoami" },
      ...extra,
    });
  const run = async (signal?: AbortSignal) => {
    const deployment = await enqueue();
    return { deployment, result: await pipeline.run(deployment.id, { owner: "worker-1", signal }) };
  };
  return {
    context,
    store,
    contexts,
    agent,
    agents,
    imageBuilder,
    dockerfileBuilder,
    fetcher,
    workspace,
    published,
    pipeline,
    enqueue,
    run,
  };
}

describe("successful deployments", () => {
  test("an image resource goes queued, preparing, starting, verifying, active", async () => {
    const t = setup();
    const { deployment, result } = await t.run();
    expect(result).toEqual({ outcome: "active", deploymentId: deployment.id, superseded: null });
    expect(t.store.history(deployment.id)).toEqual(["preparing", "starting", "verifying", "active"]);
    const stored = await t.store.get(deployment.id);
    expect(stored?.status).toBe("active");
    expect(stored?.effectiveConfig?.resource).toEqual(WHOAMI);
    expect(stored?.artifact?.imageDigest).toBeDefined();
    expect(stored?.spec?.services[0]?.image.ref).toBe("traefik/whoami");
    expect(stored?.specHash).toMatch(/^[0-9a-f]{64}$/);
    expect(t.fetcher.fetched).toEqual([]);
    expect(t.imageBuilder.requests).toHaveLength(1);
    expect(t.contexts.statuses.get(t.context.resource.id)).toEqual(["deploying", "running"]);
    expect(t.published.map(event => event.name).at(-1)).toBe("deployment.succeeded");
    expect(t.workspace.cleaned).toEqual([deployment.id]);
  });

  test("a git resource is fetched, reads paas.yaml and goes through building", async () => {
    const t = setup(GIT_APP);
    t.workspace.paasYaml =
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    healthCheck:\n      type: http\n      path: /health\n";
    const { deployment, result } = await t.run();
    expect(result.outcome).toBe("active");
    expect(t.store.history(deployment.id)).toEqual(["preparing", "building", "starting", "verifying", "active"]);
    expect(t.fetcher.fetched[0]?.url).toBe("https://github.com/acme/api.git");
    expect(t.dockerfileBuilder.requests[0]?.source?.commitSha).toHaveLength(40);
    const stored = await t.store.get(deployment.id);
    expect(stored?.effectiveConfig?.resource).toMatchObject({ healthCheck: { type: "http", path: "/health" } });
  });

  test("a Git trigger's deployment fetches its exact commit, not its ref (NTA-92)", async () => {
    const t = setup(GIT_APP);
    const commitSha = "0123456789abcdef0123456789abcdef01234567";
    const deployment = await t.enqueue({
      trigger: "git_tag",
      sourceRef: { kind: "git", url: "https://github.com/acme/api.git", ref: "refs/tags/v1.0.0", commitSha },
    });
    const result = await t.pipeline.run(deployment.id, { owner: "worker-1" });
    expect(result.outcome).toBe("active");
    expect(t.fetcher.fetched[0]?.ref).toBe(commitSha);
    expect((await t.store.get(deployment.id))?.sourceRef).toMatchObject({ ref: "refs/tags/v1.0.0", commitSha });
  });

  test("redeploying supersedes the previous revision when the new one starts (recreate)", async () => {
    const t = setup();
    const first = await t.run();
    const second = await t.run();
    expect(second.result).toEqual({
      outcome: "active",
      deploymentId: second.deployment.id,
      superseded: first.deployment.id,
    });
    expect((await t.store.get(first.deployment.id))?.status).toBe("superseded");
    expect(second.deployment.revision).toBe(2);
  });

  test("a rollback reuses the artifact and configuration without fetching or building", async () => {
    const t = setup(GIT_APP);
    const first = await t.run();
    await t.run();
    const original = await t.store.get(first.deployment.id);
    const rollback = await t.enqueue({
      trigger: "rollback",
      rollbackOf: first.deployment.id,
      artifact: original?.artifact,
    });
    const result = await t.pipeline.run(rollback.id, { owner: "worker-1" });
    expect(result.outcome).toBe("active");
    expect(rollback.revision).toBe(3);
    expect(t.fetcher.fetched).toHaveLength(2);
    expect(t.dockerfileBuilder.requests).toHaveLength(2);
    const stored = await t.store.get(rollback.id);
    expect(stored?.artifact).toEqual(original?.artifact);
    expect(stored?.effectiveConfig).toEqual(original?.effectiveConfig);
  });

  test("a linked repository is fetched and built with a short-lived credential (M3)", async () => {
    const LINKED: ResourceSpec = {
      type: "application",
      source: {
        kind: "git",
        repository: {
          url: "https://github.com/acme/api.git",
          repositoryLinkId: "0194f5a0-0000-7000-8000-0000000000aa",
        },
      },
    };
    const asked: GitSource[] = [];
    const t = setup(LINKED, {
      credentials: {
        async forSource(source) {
          asked.push(source);
          return { username: "x-access-token", token: "ghs_test", expiresAt: new Date(Date.now() + 3_600_000) };
        },
      },
    });
    const { result } = await t.run();
    expect(result.outcome).toBe("active");
    expect(asked.map(source => source.repositoryLinkId)).toEqual(["0194f5a0-0000-7000-8000-0000000000aa"]);
    expect(t.fetcher.credentials).toEqual([{ username: "x-access-token", token: "ghs_test" }]);
    expect(t.agent.builds[0]?.credential).toBe("ghs_test");
    // An unlinked repository asks for nothing.
    const unlinked = setup(GIT_APP, { credentials: { forSource: async () => Promise.reject(new Error("unused")) } });
    expect((await unlinked.run()).result.outcome).toBe("active");
    expect(unlinked.fetcher.credentials).toEqual([undefined]);
  });

  test("an inaccessible repository fails the fetch step with its code", async () => {
    const LINKED: ResourceSpec = {
      type: "application",
      source: {
        kind: "git",
        repository: {
          url: "https://github.com/acme/api.git",
          repositoryLinkId: "0194f5a0-0000-7000-8000-0000000000aa",
        },
      },
    };
    const t = setup(LINKED, {
      credentials: {
        forSource: async () => Promise.reject(new AcornError("REPOSITORY_NOT_ACCESSIBLE", "The App lost access")),
      },
    });
    const { deployment, result } = await t.run();
    expect(result.outcome).toBe("failed");
    expect((await t.store.get(deployment.id))?.error).toMatchObject({
      code: "REPOSITORY_NOT_ACCESSIBLE",
      step: "fetch",
    });
    expect(t.fetcher.fetched).toEqual([]);
  });
});

describe("failures at each step", () => {
  const cases: [string, ResourceSpec, (t: ReturnType<typeof setup>) => void, ErrorCode, DeploymentStatus[]][] = [
    [
      "fetch",
      GIT_APP,
      t => (t.fetcher.behaviour = new Error("git: authentication failed for token ghp_secret")),
      "SOURCE_FETCH_FAILED",
      ["preparing", "failed"],
    ],
    [
      "resolve (invalid paas.yaml)",
      GIT_APP,
      t => (t.workspace.paasYaml = "version: 2\n"),
      "INVALID_PAAS_CONFIG",
      ["preparing", "failed"],
    ],
    [
      "build",
      GIT_APP,
      t => (t.dockerfileBuilder.behaviour = new AcornError("BUILD_FAILED", "Dockerfile step 3 failed")),
      "BUILD_FAILED",
      ["preparing", "building", "failed"],
    ],
    [
      "build (image pull)",
      WHOAMI,
      t => (t.imageBuilder.behaviour = new AcornError("IMAGE_PULL_FAILED", "manifest unknown")),
      "IMAGE_PULL_FAILED",
      ["preparing", "failed"],
    ],
    [
      "apply",
      WHOAMI,
      t => (t.agent.behaviour = new Error("docker compose exited with 1")),
      "RUNTIME_APPLY_FAILED",
      ["preparing", "starting", "verifying", "failed"],
    ],
    [
      "verify",
      WHOAMI,
      t =>
        (t.agent.behaviour = {
          networksCreated: [],
          edgeAttached: [],
          containers: [],
          healthy: false,
          services: [{ service: "web", healthy: false }],
        }),
      "HEALTHCHECK_FAILED",
      ["preparing", "starting", "verifying", "failed"],
    ],
  ];

  test.each(cases)("%s", async (_, spec, arrange, code, history) => {
    const t = setup(spec);
    arrange(t);
    const { deployment, result } = await t.run();
    expect(result).toMatchObject({ outcome: "failed", error: { code } });
    expect(t.store.history(deployment.id)).toEqual(history);
    const stored = await t.store.get(deployment.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.error?.code).toBe(code);
    // Unknown errors never leak their message (tokens, tool output).
    expect(JSON.stringify(stored?.error)).not.toContain("ghp_secret");
    expect(t.published.at(-1)).toMatchObject({ name: "deployment.failed", payload: { errorCode: code } });
    expect(t.workspace.cleaned).toEqual([deployment.id]);
  });

  test("snapshot: an invalid derived spec is refused before the runtime is touched", async () => {
    const engine = createFakeConfigEngine();
    const t = setup(WHOAMI, { config: { ...engine, derive: input => ({ ...engine.derive(input), services: [] }) } });
    const { deployment, result } = await t.run();
    expect(result).toMatchObject({ outcome: "failed", error: { code: "VALIDATION_ERROR", step: "snapshot" } });
    expect(t.agent.deployed).toEqual([]);
    expect((await t.store.get(deployment.id))?.spec).toBeUndefined();
  });

  test("the runtime status turns failed only once the runtime was touched", async () => {
    const t = setup(GIT_APP);
    t.dockerfileBuilder.behaviour = new Error("boom");
    await t.run();
    expect(t.contexts.statuses.get(t.context.resource.id)).toBeUndefined();
    t.dockerfileBuilder.behaviour = { imageRef: "x" };
    t.agent.behaviour = new Error("boom");
    await t.run();
    expect(t.contexts.statuses.get(t.context.resource.id)).toEqual(["deploying", "failed"]);
  });

  test.each<[string, ResourceSpec, string]>([
    ["unsupported resource types", { type: "cache", engine: "redis", version: "8" }, "UNSUPPORTED_RESOURCE_TYPE"],
    [
      "compose builds",
      {
        ...GIT_APP,
        source: {
          kind: "git",
          repository: { url: "https://x.re/a.git" },
          build: { type: "compose", composeFile: "compose.yaml" },
        },
      } as ResourceSpec,
      "UNSUPPORTED_BUILD_TYPE",
    ],
  ])("refuses %s", async (_, spec, code) => {
    const t = setup(spec);
    const { result } = await t.run();
    expect(result).toMatchObject({ outcome: "failed", error: { code } });
  });
});

describe("cancellation", () => {
  test("cancelling during the build stops the builder and ends cancelled", async () => {
    const t = setup(GIT_APP);
    const controller = new AbortController();
    t.dockerfileBuilder.behaviour = async signal => {
      controller.abort();
      return untilAborted(signal);
    };
    const { deployment, result } = await t.run(controller.signal);
    expect(result).toEqual({ outcome: "cancelled", deploymentId: deployment.id });
    const stored = await t.store.get(deployment.id);
    expect(stored).toMatchObject({ status: "cancelled", error: { code: "CANCELLED", step: "build" } });
    expect(t.agent.deployed).toEqual([]);
  });

  test("a cancellation after the runtime started is not honoured", async () => {
    const t = setup();
    const controller = new AbortController();
    t.agent.behaviour = async () => {
      controller.abort();
      return { networksCreated: [], edgeAttached: [], containers: [], healthy: true, services: [] };
    };
    const { result } = await t.run(controller.signal);
    expect(result.outcome).toBe("active");
  });
});

describe("leases", () => {
  test("a deployment already claimed or busy is not run twice", async () => {
    const t = setup();
    const first = await t.enqueue();
    const second = await t.enqueue();
    await t.store.claim(first.id, "other-worker", 60_000);
    expect(await t.pipeline.run(second.id, { owner: "worker-1" })).toEqual({
      outcome: "not_claimed",
      deploymentId: second.id,
    });
    expect(await t.pipeline.run(first.id, { owner: "worker-1" })).toEqual({
      outcome: "not_claimed",
      deploymentId: first.id,
    });
  });

  test("an expired lease stops the pipeline without writing anything else", async () => {
    const t = setup(GIT_APP, { leaseMs: 30 });
    let record: DeploymentRecord | undefined;
    t.dockerfileBuilder.behaviour = async signal => {
      t.store.expireLease(record!.id);
      return untilAborted(signal);
    };
    record = await t.enqueue();
    const result = await t.pipeline.run(record.id, { owner: "worker-1" });
    expect(result).toEqual({ outcome: "lease_lost", deploymentId: record.id });
    expect((await t.store.get(record.id))?.status).toBe("building");

    const recovered = await t.pipeline.recoverInterrupted();
    expect(recovered.map(entry => [entry.id, entry.status, entry.error?.code])).toEqual([
      [record.id, "failed", "INTERRUPTED"],
    ]);
    expect(t.published.at(-1)).toMatchObject({ name: "deployment.failed", payload: { errorCode: "INTERRUPTED" } });
  });

  test("the lease is renewed while a long step runs", async () => {
    const t = setup(GIT_APP, { leaseMs: 30 });
    t.dockerfileBuilder.behaviour = async () => {
      await Bun.sleep(100);
      return { imageRef: "acorn.local/x:1" };
    };
    const { result } = await t.run();
    expect(result.outcome).toBe("active");
  });
});

describe("servers (M2)", () => {
  test("the build and the deployment go to the agent of the environment's server", async () => {
    const t = setup(GIT_APP);
    const nodeId = Bun.randomUUIDv7();
    const node = createFakeAgent();
    t.agents.agents.set(nodeId, node);
    t.agents.environments.set(t.context.environment.id, nodeId);
    const { result } = await t.run();
    expect(result.outcome).toBe("active");
    expect(t.agents.resolved).toEqual([nodeId]);
    expect(t.agent.builds).toEqual([]);
    expect(t.agent.deployed).toEqual([]);
    // The node clones the commit the control plane fetched, from the same repository (M2-B).
    const [build] = node.builds;
    expect(build?.request.repository).toEqual({ url: "https://github.com/acme/api.git", ref: "main" });
    expect(build?.request.source?.commitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(node.deployed).toHaveLength(1);
  });

  test("an image build carries no repository", async () => {
    const t = setup();
    await t.run();
    expect(t.agent.builds[0]?.request).toMatchObject({ build: { type: "image" } });
    expect(t.agent.builds[0]?.request.repository).toBeUndefined();
  });

  test("an offline server fails the deployment with AGENT_UNREACHABLE before anything runs (I24)", async () => {
    const t = setup();
    const nodeId = Bun.randomUUIDv7();
    t.agents.agents.set(nodeId, createFakeAgent());
    t.agents.environments.set(t.context.environment.id, nodeId);
    t.agents.offline.add(nodeId);
    const { deployment, result } = await t.run();
    expect(result).toMatchObject({ outcome: "failed", error: { code: "AGENT_UNREACHABLE", step: "build" } });
    expect(t.store.history(deployment.id)).toEqual(["preparing", "failed"]);
    expect(t.contexts.statuses.get(t.context.resource.id)).toBeUndefined();
  });
});
