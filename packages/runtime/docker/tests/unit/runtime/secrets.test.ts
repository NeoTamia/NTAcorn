import { beforeEach, describe, expect, test } from "bun:test";
import {
  AcornError,
  secretsDirectory,
  type DeliveredSecret,
  type DeploymentSecretFiles,
  type DeploymentSpec,
  type RuntimeAdapter,
  type SecretRef,
} from "@neotamia/ntacorn-contracts";
import { createFakeEdge, testIds, type TestIds } from "@neotamia/ntacorn-test-utils";
import { createDockerRuntime } from "@/adapter";
import { createComposeEmitter } from "@/emitter";
import { createFakeCompose, type FakeCompose } from "./support/compose";
import { createFakeEngine, type FakeEngine } from "./support/fake-engine";
import { recordingContext, refOf, whoamiSpec } from "./support/specs";

// M5-A and M5-D in the Docker runtime: delivered secrets go to the deployment's tmpfs and into the
// Compose file, the replaced deployments' files go, and secret values never reach events or logs.

const EDGE = "acorn-caddy-unit";
const MASK = "***";

/** In-memory DeploymentSecretFiles, as `createSecretFileStore` behaves. */
function memoryFiles(): DeploymentSecretFiles & {
  dirs: Map<string, { resourceId: string; secrets: DeliveredSecret[] }>;
} {
  const dirs = new Map<string, { resourceId: string; secrets: DeliveredSecret[] }>();
  return {
    dirs,
    async write(target, secrets) {
      dirs.set(target.deploymentId, { resourceId: target.resourceId, secrets: [...secrets] });
      return Object.fromEntries(
        secrets.map(secret => [secret.key, `${secretsDirectory(target.deploymentId)}/${secret.key}`])
      );
    },
    async read(deploymentId) {
      return dirs.get(deploymentId)?.secrets ?? null;
    },
    async retain(resourceId, deploymentId) {
      const removed = [...dirs]
        .filter(([id, dir]) => dir.resourceId === resourceId && id !== deploymentId)
        .map(([id]) => id);
      for (const id of removed) dirs.delete(id);
      return removed;
    },
    async removeResource(resourceId) {
      const removed = [...dirs].filter(([, dir]) => dir.resourceId === resourceId).map(([id]) => id);
      for (const id of removed) dirs.delete(id);
      return removed;
    },
  };
}

const redactor = (values: readonly string[]) => ({
  redact: (line: string) => values.reduce((text, value) => text.replaceAll(value, MASK), line),
});

/** The whoami spec with an env secret and a file secret. */
function withSecrets(spec: DeploymentSpec): DeploymentSpec {
  const service = spec.services[0];
  if (!service) throw new Error("no service");
  service.secrets = ["API_KEY", "DB_PASSWORD"];
  spec.secrets = [
    {
      key: "API_KEY",
      secretRef: { provider: "acorn", key: "environment/e/API_KEY" },
      target: { kind: "env", name: "API_KEY" },
    },
    {
      key: "DB_PASSWORD",
      secretRef: { provider: "vault-1", key: "db" },
      target: { kind: "file", path: "/etc/app/db" },
    },
  ];
  return spec;
}

const VALUES: Record<string, string> = { "environment/e/API_KEY": "api-key-value-1", db: "db-password-value-1" };
const resolver = (values = VALUES) => ({
  async resolve(ref: SecretRef) {
    const value = values[ref.key];
    if (value === undefined) throw new AcornError("SECRET_NOT_FOUND", "unknown");
    return value;
  },
});

let engine: FakeEngine;
let compose: FakeCompose;
let ids: TestIds;
let files: ReturnType<typeof memoryFiles>;
let runtime: RuntimeAdapter;

beforeEach(() => {
  engine = createFakeEngine();
  compose = createFakeCompose(engine);
  ids = testIds();
  files = memoryFiles();
  runtime = createDockerRuntime({
    instanceId: ids.instanceId,
    edge: createFakeEdge(EDGE),
    emitter: createComposeEmitter(),
    stateDir: "/nonexistent",
    engine,
    compose,
    probes: { run: async () => ({ exitCode: 0, output: "HTTP/1.1 200 OK" }) },
    startupDelayMs: 0,
    secretFiles: files,
    redactor,
  });
  engine.addContainer({ Name: EDGE });
});

describe("secrets in the Docker runtime (M5-A, M5-D)", () => {
  test("declares the capability", () => {
    expect(runtime.capabilities().secrets).toBe(true);
  });

  test("writes the deployment's secrets to its tmpfs and emits env and file secrets", async () => {
    const spec = withSecrets(whoamiSpec({ ids }));
    const { ctx } = recordingContext();
    await runtime.apply(spec, { ...ctx, resolveSecret: resolver() });
    expect(files.dirs.get(spec.deploymentId)?.secrets).toEqual([
      { key: "API_KEY", value: "api-key-value-1" },
      { key: "DB_PASSWORD", value: "db-password-value-1" },
    ]);
    const file = compose.files.at(-1);
    expect(file?.services.web?.environment?.API_KEY).toBe("api-key-value-1");
    expect(file?.services.web?.secrets).toEqual([{ source: "DB_PASSWORD", target: "/etc/app/db" }]);
    expect(file?.secrets).toEqual({ DB_PASSWORD: { file: `${secretsDirectory(spec.deploymentId)}/DB_PASSWORD` } });
  });

  test("removes the files of the replaced deployment, and all of them with the resource", async () => {
    const first = withSecrets(whoamiSpec({ ids }));
    await runtime.apply(first, { ...recordingContext().ctx, resolveSecret: resolver() });
    const second = withSecrets(whoamiSpec({ ids, revision: 2 }));
    await runtime.apply(second, {
      ...recordingContext().ctx,
      resolveSecret: resolver({ ...VALUES, db: "db-password-value-2" }),
    });
    expect([...files.dirs.keys()]).toEqual([second.deploymentId]);
    await runtime.remove(refOf(second), { volumes: "per-retention" });
    expect(files.dirs.size).toBe(0);
  });

  test("keeps the previous files when Compose fails", async () => {
    const first = withSecrets(whoamiSpec({ ids }));
    await runtime.apply(first, { ...recordingContext().ctx, resolveSecret: resolver() });
    compose.failWith = new AcornError("RUNTIME_APPLY_FAILED", "compose failed");
    const second = withSecrets(whoamiSpec({ ids, revision: 2 }));
    await expect(runtime.apply(second, { ...recordingContext().ctx, resolveSecret: resolver() })).rejects.toThrow();
    expect(files.dirs.has(first.deploymentId)).toBe(true);
  });

  test("redacts the values from the events of apply and from the container logs", async () => {
    const spec = withSecrets(whoamiSpec({ ids }));
    compose.output = ["pulling with api-key-value-1", "db-password-value-1 leaked"];
    const { ctx, events } = recordingContext();
    await runtime.apply(spec, { ...ctx, resolveSecret: resolver() });
    const logged = events.map(event => event.message).join("\n");
    expect(logged).toContain(`pulling with ${MASK}`);
    expect(logged).not.toContain("api-key-value-1");
    expect(logged).not.toContain("db-password-value-1");

    const container = [...engine.containers.values()].find(entry => entry.Name.endsWith("-web-1"));
    if (container) container.output = [{ stream: "stdout", line: "2026-12-25T06:00:00Z token=api-key-value-1" }];
    const lines = [];
    for await (const line of runtime.logs(refOf(spec), {})) lines.push(line.line);
    expect(lines).toEqual([`token=${MASK}`]);
  });

  test("keeps env-only secrets in the tmpfs, unmounted, so logs stay redacted after a restart", async () => {
    const spec = whoamiSpec({ ids });
    spec.services[0]!.secrets = ["API_KEY"];
    spec.secrets = [withSecrets(whoamiSpec({ ids })).secrets[0]!];
    await runtime.apply(spec, { ...recordingContext().ctx, resolveSecret: resolver() });
    expect(files.dirs.get(spec.deploymentId)?.secrets).toEqual([{ key: "API_KEY", value: "api-key-value-1" }]);
    const file = compose.files.at(-1);
    expect(file?.services.web?.environment?.API_KEY).toBe("api-key-value-1");
    // Only `file` targets are mounted.
    expect(file?.services.web?.secrets).toBeUndefined();
    expect(file?.secrets).toBeUndefined();
    const container = [...engine.containers.values()].find(entry => entry.Name.endsWith("-web-1"));
    if (container) container.output = [{ stream: "stdout", line: "2026-12-25T06:00:00Z key api-key-value-1" }];
    const lines = [];
    for await (const line of runtime.logs(refOf(spec), {})) lines.push(line.line);
    expect(lines).toEqual([`key ${MASK}`]);

    // A restarted agent or API process has no memory of the values: it reads them from the tmpfs.
    const restarted = createDockerRuntime({
      instanceId: ids.instanceId,
      edge: createFakeEdge(EDGE),
      emitter: createComposeEmitter(),
      stateDir: "/nonexistent",
      engine,
      compose,
      startupDelayMs: 0,
      secretFiles: files,
      redactor,
    });
    const after = [];
    for await (const line of restarted.logs(refOf(spec), { follow: false })) after.push(line.line);
    expect(after).toEqual([`key ${MASK}`]);
  });

  test("refuses file secrets without a tmpfs, but injects env secrets", async () => {
    const bare = createDockerRuntime({
      instanceId: ids.instanceId,
      edge: createFakeEdge(EDGE),
      emitter: createComposeEmitter(),
      stateDir: "/nonexistent",
      engine,
      compose,
      startupDelayMs: 0,
    });
    const spec = withSecrets(whoamiSpec({ ids }));
    await expect(bare.apply(spec, { ...recordingContext().ctx, resolveSecret: resolver() })).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    const envOnly = whoamiSpec({ ids });
    envOnly.services[0]!.secrets = ["API_KEY"];
    envOnly.secrets = [withSecrets(whoamiSpec({ ids })).secrets[0]!];
    await bare.apply(envOnly, { ...recordingContext().ctx, resolveSecret: resolver() });
    expect(compose.files.at(-1)?.services.web?.environment?.API_KEY).toBe("api-key-value-1");
  });
});
