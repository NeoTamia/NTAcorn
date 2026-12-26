import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, type DeploymentSpec, type LogStream, type RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import { createCaddyEdge } from "@neotamia/ntacorn-edge-caddy";
import { createNodeLogs, type NodeLogs } from "@neotamia/ntacorn-logs";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";
import { makeContext, makeDeploymentSpec, makeEffectiveConfig, testIds } from "@neotamia/ntacorn-test-utils";
import { createFakeLoki, createFakeOtlp, type FakeLoki, type FakeOtlp } from "@neotamia/ntacorn-test-utils/services";
import { agentRedactor } from "@/logs";

// File logs of a node against the real Docker daemon (lot AB, M5-E, M5-F, spec M5 3.5 criteria 2
// and 3): a busybox resource with a secret deployed eleven times, its output captured per revision,
// redacted (by the Docker runtime with lot AA's redactor),
// kept for the last ten revisions, and forwarded in batches to a fake Loki (18720) and a fake OTLP
// collector (18721). Docker is shared: a random instanceId, and everything carrying its label
// removed in afterAll.

const available = (command: string[]) => {
  try {
    return Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};
const ready = available(["docker", "info"]);
const TIMEOUT = 300_000;
const IMAGE = "busybox:1.37.0";
const SECRET = "s3cr3t-lotab-value";

const ids = testIds();
let stateDir: string;
let runtime: RuntimeAdapter;
let logs: NodeLogs;
let loki: FakeLoki;
let otlp: FakeOtlp;
const specs: DeploymentSpec[] = [];

/** A busybox revision printing its revision on stdout and stderr, and the secret on stdout. */
function revision(number: number): DeploymentSpec {
  const context = makeContext({
    ids,
    spec: { type: "application", source: { kind: "image", image: IMAGE }, ports: [] },
  });
  const spec = makeDeploymentSpec({
    config: { ...makeEffectiveConfig(context), strategy: "recreate" },
    instanceId: ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: number,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "worker" },
    artifact: { imageRef: IMAGE },
  });
  const [service] = spec.services;
  if (!service) throw new Error("makeDeploymentSpec returned no service");
  // A secret variable, frozen with the revision (M5-B) and given to the container as TOKEN.
  spec.secrets = [
    { key: "TOKEN", secretRef: { provider: "acorn", key: "TOKEN" }, target: { kind: "env", name: "TOKEN" } },
  ];
  service.secrets = ["TOKEN"];
  service.command = [
    "sh",
    "-c",
    'echo "rev-$ACORN_REVISION"; echo "token=$TOKEN"; echo "err-$ACORN_REVISION" >&2; exec sleep 3600',
  ];
  return spec;
}

const lines = async (spec: DeploymentSpec, stream: LogStream) =>
  (await logs.deploymentLogs(spec.deploymentId, { resourceId: ids.resourceId, stream })).items.map(line => line.line);

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // oxlint-disable-next-line no-await-in-loop -- polls one check after the other
  while (!(await Promise.resolve(check()).catch(() => false))) {
    if (Date.now() > deadline) throw new Error("Timed out");
    // oxlint-disable-next-line no-await-in-loop -- see above
    await Bun.sleep(100);
  }
}

/**
 * Deploys the next revision as the agent does: build output, then the apply through the node logs'
 * runtime with the frozen secrets of the revision. The Docker runtime redacts the containers'
 * output with lot AA's redactor; the build lines are redacted with the resource's last secrets.
 */
async function deploy(number: number): Promise<DeploymentSpec> {
  const spec = revision(number);
  const build = logs.buildSink({ resourceId: ids.resourceId, deploymentId: spec.deploymentId });
  build.write(number === 1 ? `pulling ${IMAGE}` : `pulling ${IMAGE} with token ${SECRET}`);
  await logs.runtime.apply(spec, {
    signal: new AbortController().signal,
    emit: () => undefined,
    resolveSecret: { resolve: async () => SECRET },
  });
  specs.push(spec);
  await until(async () => (await lines(spec, "stdout")).includes(`rev-${number}`));
  return spec;
}

function docker(...args: string[]): string {
  return Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "ignore" })
    .stdout.toString()
    .trim();
}

beforeAll(async () => {
  if (!ready) return;
  stateDir = await mkdtemp(join(tmpdir(), "acorn-lotab-logs-"));
  if (!docker("image", "ls", "-q", IMAGE)) docker("pull", IMAGE);
  loki = createFakeLoki({ port: 18720 });
  otlp = createFakeOtlp({ port: 18721 });
  runtime = createDockerRuntime({
    edge: createCaddyEdge({ containerName: "acorn-caddy-lotab-unused" }),
    emitter: createComposeEmitter(),
    instanceId: ids.instanceId,
    stateDir,
    redactor: createRedactor,
  });
  logs = createNodeLogs({
    stateDir,
    runtime,
    forwarders: [
      { kind: "loki", url: loki.url, labels: { node: "lotab" } },
      { kind: "otlp", url: otlp.url },
    ],
    // As in the agent: the runtime redacts the output, lot AA's redactor covers the build lines.
    redactor: agentRedactor,
    runtimeRedacts: true,
    forwarding: { intervalMs: 200 },
    retryMs: 200,
  });
}, TIMEOUT);

afterAll(async () => {
  if (!ready) return;
  await logs?.close();
  await runtime
    ?.remove(
      {
        instanceId: ids.instanceId,
        projectId: ids.projectId,
        environmentId: ids.environmentId,
        resourceId: ids.resourceId,
      },
      { volumes: "delete-all" }
    )
    .catch(() => undefined);
  const label = `label=${LABELS.instance}=${ids.instanceId}`;
  for (const id of docker("ps", "-aq", "--filter", label).split("\n").filter(Boolean)) docker("rm", "-f", id);
  for (const id of docker("network", "ls", "-q", "--filter", label).split("\n").filter(Boolean))
    docker("network", "rm", id);
  await loki?.stop();
  await otlp?.stop();
  if (stateDir) await rm(stateDir, { recursive: true, force: true });
}, TIMEOUT);

describe.skipIf(!ready)("file logs of a node on Docker", () => {
  test(
    "the logs of revision N-3 are readable after 4 redeployments, redacted",
    async () => {
      for (let number = 1; number <= 5; number += 1)
        // oxlint-disable-next-line no-await-in-loop -- one revision after the other, as the queue does
        await deploy(number);
      const latest = specs.at(-1)?.revision ?? 0;
      const target = specs.find(spec => spec.revision === latest - 3);
      if (!target) throw new Error("No revision N-3");
      expect(target.revision).toBe(2);
      expect(await lines(target, "stdout")).toEqual(["rev-2", "token=[redacted]"]);
      expect(await lines(target, "stderr")).toEqual(["err-2"]);
      expect(await lines(target, "build")).toEqual([`pulling ${IMAGE} with token [redacted]`]);
      const tail = await logs.deploymentLogs(target.deploymentId, {
        resourceId: ids.resourceId,
        stream: "stdout",
        tail: 1,
      });
      expect(tail.items.map(line => line.line)).toEqual(["token=[redacted]"]);
      // The capture follows the deployment the resource runs: the latest one.
      expect(logs.collector.captured().get(ids.resourceId)).toBe(specs.at(-1)?.deploymentId);
    },
    TIMEOUT
  );

  test(
    "after 11 revisions the oldest is purged, the ten others stay",
    async () => {
      for (let number = specs.length + 1; number <= 11; number += 1)
        // oxlint-disable-next-line no-await-in-loop -- one revision after the other
        await deploy(number);
      await until(async () => (await logs.store.deployments(ids.resourceId)).length === 10);
      const [first, second] = specs;
      if (!first || !second) throw new Error("Missing revisions");
      await expect(lines(first, "stdout")).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await lines(second, "stdout")).toEqual(["rev-2", "token=[redacted]"]);
      expect(await logs.store.deployments(ids.resourceId)).toEqual(
        specs
          .slice(1)
          .map(spec => spec.deploymentId)
          .toReversed()
      );
    },
    TIMEOUT
  );

  test(
    "Loki and the OTLP collector receive the runtime lines in batches",
    async () => {
      await until(() => loki.lines({ revision: "11" }).includes("rev-11") && otlp.lines().includes("rev-11"));
      const pushed = loki.pushes.flat().reduce((count, stream) => count + stream.values.length, 0);
      // 11 revisions of 3 lines each, in fewer pushes than lines.
      expect(pushed).toBeGreaterThanOrEqual(33);
      expect(loki.pushes.length).toBeLessThan(pushed);
      expect(loki.lines({ revision: "4", stream: "stderr" })).toEqual(["err-4"]);
      expect(loki.lines()).not.toContain(`token=${SECRET}`);
      const [stream] = loki.pushes.flat();
      expect(stream?.stream).toMatchObject({
        node: "lotab",
        project_id: ids.projectId,
        environment_id: ids.environmentId,
        resource_id: ids.resourceId,
      });
      expect(otlp.lines()).toContain("token=[redacted]");
      expect(otlp.lines()).not.toContain(`token=${SECRET}`);
      expect(otlp.exports.length).toBeLessThan(otlp.lines().length);
    },
    TIMEOUT
  );
});
