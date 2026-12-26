import { describe, expect, test } from "bun:test";
import {
  POSTGRES_IMAGES,
  type ConfigVariable,
  type DeploymentContext,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import {
  createFakeAgent,
  createFakeAgentRegistry,
  createFakeBuilder,
  createFakeContextPort,
  createFakeFetcher,
  createFakePreviewSeeder,
  createFakeSecretProvider,
  createFakeSecretProviderRegistry,
  createFakeWorkspace,
  createMemoryDeploymentStore,
  createMemorySecretStore,
  makeContext,
  WHOAMI,
} from "@neotamia/ntacorn-test-utils";
import { createDeploymentPipeline, projectConfigEngine, type PipelineDependencies } from "@/index";

// M5 steps of the pipeline: `secrets` resolves and freezes the secrets of the spec (M5-B), `seed`
// seeds a preview database (M5-K); the `database` type runs postgres (M5-J). The real configuration
// engine derives the secrets from the variables of the context.

const VAULT_ID = "01a2b215-0000-7000-8000-0000000000aa";

function setup(
  options: {
    spec?: ResourceSpec;
    variables?: ConfigVariable[];
    change?: (context: DeploymentContext) => void;
    dependencies?: Partial<PipelineDependencies>;
  } = {}
) {
  const context = makeContext({ spec: options.spec ?? WHOAMI });
  context.variables = options.variables ?? [];
  options.change?.(context);
  const store = createMemoryDeploymentStore();
  const imageBuilder = createFakeBuilder("image");
  const agent = createFakeAgent(undefined, { builders: { image: imageBuilder } });
  const vault = createFakeSecretProvider("vault", { "shop/db": "first-password" });
  const builtin = createFakeSecretProvider("builtin", {
    [`resource/${context.resource.id}/TOKEN`]: "builtin-token",
  });
  const providers = createFakeSecretProviderRegistry({ [VAULT_ID]: vault, acorn: builtin });
  const snapshots = createMemorySecretStore();
  const seeder = createFakePreviewSeeder();
  const pipeline = createDeploymentPipeline({
    store,
    context: createFakeContextPort(context),
    agents: createFakeAgentRegistry(agent),
    fetcher: createFakeFetcher(),
    workspace: createFakeWorkspace(),
    config: projectConfigEngine,
    secrets: { providers, snapshots },
    seeder,
    ...options.dependencies,
  });
  const run = async (extra: Partial<Parameters<typeof store.enqueue>[0]> = {}) => {
    const deployment = await store.enqueue({
      resourceId: context.resource.id,
      trigger: "cli",
      triggeredBy: "admin",
      sourceRef: { kind: "image", image: "traefik/whoami" },
      ...extra,
    });
    return { deployment, result: await pipeline.run(deployment.id, { owner: "worker-1" }) };
  };
  return { context, store, agent, imageBuilder, vault, builtin, providers, snapshots, seeder, pipeline, run };
}

/** The steps a deployment entered, in order. */
const stepsOf = (t: ReturnType<typeof setup>, deploymentId: string) =>
  t.store.events
    .filter(entry => entry.deploymentId === deploymentId && entry.event.type === "step")
    .map(entry => entry.event.data?.step);

const SECRETS: ConfigVariable[] = [
  {
    key: "DB_PASSWORD",
    value: "",
    isSecret: true,
    level: "resource",
    secretRef: { provider: VAULT_ID, key: "shop/db" },
    mountPath: "/run/secrets/db",
  },
  { key: "TOKEN", value: "encrypted", isSecret: true, level: "resource" },
];

describe("secrets step (M5-B)", () => {
  test("resolves every secret of the spec, freezes the snapshot, and hands the values to the agent", async () => {
    const t = setup({ variables: SECRETS });
    const { deployment, result } = await t.run();
    expect(result.outcome).toBe("active");
    expect(stepsOf(t, deployment.id).slice(0, 5)).toEqual(["resolve", "build", "snapshot", "secrets", "apply"]);
    expect(t.agent.secrets.get(deployment.id)).toEqual({ DB_PASSWORD: "first-password", TOKEN: "builtin-token" });
    expect((await t.snapshots.read(deployment.id))?.map(secret => [secret.key, secret.version])).toEqual([
      ["DB_PASSWORD", "1"],
      ["TOKEN", "1"],
    ]);
    // One call per provider, for the environment of the deployment.
    expect(t.vault.calls).toEqual([["shop/db"]]);
    expect(t.providers.asked.every(ctx => ctx.environmentId === t.context.environment.id)).toBe(true);
    // NTA-44: the providers get the resource and the variables the deployment started with.
    expect(t.providers.asked.every(ctx => ctx.resourceId === t.context.resource.id)).toBe(true);
    expect(t.providers.asked[0]?.variables?.map(variable => variable.key)).toEqual(
      t.context.variables.map(variable => variable.key)
    );
    // The spec carries references only.
    const stored = await t.store.get(deployment.id);
    expect(JSON.stringify(stored?.spec)).not.toContain("first-password");
    expect(stored?.spec?.secrets.map(secret => secret.target)).toEqual([
      { kind: "file", path: "/run/secrets/db" },
      { kind: "env", name: "TOKEN" },
    ]);
  });

  test("a rotation reaches the next deployment; a rollback keeps the frozen value (criterion 1)", async () => {
    const t = setup({ variables: SECRETS });
    const first = await t.run();
    t.vault.rotate("shop/db", "second-password");
    const second = await t.run();
    expect(t.agent.secrets.get(second.deployment.id)?.DB_PASSWORD).toBe("second-password");
    const original = await t.store.get(first.deployment.id);
    const rollback = await t.run({
      trigger: "rollback",
      rollbackOf: first.deployment.id,
      artifact: original?.artifact,
    });
    expect(rollback.result.outcome).toBe("active");
    expect(t.agent.secrets.get(rollback.deployment.id)?.DB_PASSWORD).toBe("first-password");
    // The rollback did not read the providers again, and froze its own snapshot.
    expect(t.vault.calls).toHaveLength(2);
    expect((await t.snapshots.read(rollback.deployment.id))?.[0]?.version).toBe("1");
  });

  test("a missing secret or a provider down fails the secrets step before the runtime changes", async () => {
    const missing = setup({ variables: SECRETS });
    missing.vault.secrets.delete("shop/db");
    const a = await missing.run();
    expect(a.result).toMatchObject({ outcome: "failed", error: { code: "SECRET_NOT_FOUND", step: "secrets" } });
    expect(missing.agent.deployed).toEqual([]);

    const down = setup({ variables: SECRETS });
    down.vault.unavailable = true;
    const b = await down.run();
    expect(b.result).toMatchObject({
      outcome: "failed",
      error: { code: "SECRET_PROVIDER_UNAVAILABLE", step: "secrets" },
    });
    expect(down.store.history(b.deployment.id)).toEqual(["preparing", "failed"]);
    expect(await down.snapshots.read(b.deployment.id)).toBeNull();
  });

  test("without secrets in the spec, or without the dependency, the step is skipped", async () => {
    const t = setup();
    const { deployment } = await t.run();
    expect(stepsOf(t, deployment.id)).not.toContain("secrets");
    expect(t.snapshots.snapshots.size).toBe(0);

    const without = setup({ variables: SECRETS, dependencies: { secrets: undefined } });
    const run = await without.run();
    expect(run.result.outcome).toBe("active");
    expect(without.agent.secrets.has(run.deployment.id)).toBe(false);
  });
});

describe("seed step (M5-K)", () => {
  test("runs for a preview deployment before the apply, and only there", async () => {
    const preview = setup({ change: context => (context.environment.kind = "preview") });
    const { deployment } = await preview.run();
    const steps = stepsOf(preview, deployment.id);
    expect(steps.indexOf("seed")).toBe(steps.indexOf("apply") - 1);
    expect(preview.seeder.calls).toHaveLength(1);

    const permanent = setup();
    await permanent.run();
    expect(permanent.seeder.calls).toEqual([]);
  });

  test("a failed seed fails the deployment with RESTORE_FAILED", async () => {
    const t = setup({ change: context => (context.environment.kind = "preview") });
    t.seeder.failNext();
    const { result } = await t.run();
    expect(result).toMatchObject({ outcome: "failed", error: { code: "RESTORE_FAILED", step: "seed" } });
    expect(t.agent.deployed).toEqual([]);
  });
});

describe("database resources (M5-J)", () => {
  test("a postgres database deploys the official image of its version", async () => {
    const t = setup({ spec: { type: "database", engine: "postgres", version: "17" } });
    const image = POSTGRES_IMAGES["17"] as string;
    const { deployment, result } = await t.run({ sourceRef: { kind: "image", image } });
    expect(result.outcome).toBe("active");
    // The image is pinned by digest (lot AD).
    expect(t.imageBuilder.requests[0]?.build).toEqual({ type: "image", image });
    const service = (await t.store.get(deployment.id))?.spec?.services[0];
    expect(service?.ports).toEqual([{ name: "postgres", containerPort: 5432, protocol: "tcp" }]);
  });

  test("other engines stay unsupported", async () => {
    const t = setup({ spec: { type: "database", engine: "mysql", version: "8" } });
    const { result } = await t.run();
    expect(result).toMatchObject({ outcome: "failed", error: { code: "UNSUPPORTED_RESOURCE_TYPE" } });
  });
});
