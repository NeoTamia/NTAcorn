import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeploymentSpec, LogLine, LogOptions, RuntimeResourceRef } from "@neotamia/ntacorn-contracts";
import {
  createFakeLogForwarder,
  createFakeRuntime,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { captureRuntimeLogs, createLogCollector, type LogCollector } from "@/collect";
import { createFileLogStore, type FileLogStore } from "@/file";
import { createBatchingForwarder } from "@/forward";

/** A runtime whose followed output is pushed by the test, one stream per `logs` call. */
function scriptedRuntime() {
  const streams: { ref: RuntimeResourceRef; options: LogOptions; push(line: LogLine): void; end(): void }[] = [];
  return {
    streams,
    logs(ref: RuntimeResourceRef, options: LogOptions): AsyncIterable<LogLine> {
      const queue: (LogLine | null)[] = [];
      let wake: (() => void) | undefined;
      streams.push({
        ref,
        options,
        push: line => {
          queue.push(line);
          wake?.();
        },
        end: () => {
          queue.push(null);
          wake?.();
        },
      });
      return (async function* () {
        for (;;) {
          while (queue.length > 0) {
            const next = queue.shift();
            if (next === null || next === undefined) return;
            yield next;
          }
          await new Promise<void>(resolve => (wake = resolve));
        }
      })();
    },
  };
}

const ids = testIds();
function spec(revision: number): DeploymentSpec {
  const context = makeContext({ ids });
  return makeDeploymentSpec({
    config: makeEffectiveConfig(context),
    instanceId: ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "web" },
    artifact: { imageRef: "traefik/whoami" },
  });
}
const out = (text: string, at = new Date().toISOString()): LogLine => ({
  at,
  stream: "stdout",
  service: "web",
  line: text,
});

let stateDir: string;
let store: FileLogStore;
let collector: LogCollector | undefined;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "acorn-collect-"));
  store = createFileLogStore({ stateDir });
});
afterEach(async () => {
  await collector?.close();
  await rm(stateDir, { recursive: true, force: true });
});

/** Waits until `check` holds (the capture runs in the background). */
async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // oxlint-disable-next-line no-await-in-loop -- polls one check after the other
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out");
    // oxlint-disable-next-line no-await-in-loop -- see above
    await Bun.sleep(5);
  }
}

const read = async (deploymentId: string, stream: "build" | "stdout" = "stdout") =>
  (await collector?.page(deploymentId, { resourceId: ids.resourceId, stream }))?.items.map(line => line.line);

describe("createLogCollector", () => {
  test("writes and forwards the redacted output of the attached deployment", async () => {
    const runtime = scriptedRuntime();
    const fake = createFakeLogForwarder();
    const forwarder = createBatchingForwarder(fake, { intervalMs: 60_000 });
    collector = createLogCollector({
      store,
      runtime,
      forwarders: [forwarder],
      redactor: values => line => values.reduce((text, value) => text.replaceAll(value, "[redacted]"), line),
    });
    const first = spec(1);
    await collector.attach(first, { secrets: ["hunter22secret"], since: "2026-12-26T10:00:00.000Z" });
    expect(runtime.streams[0]?.options).toEqual({ follow: true, since: "2026-12-26T10:00:00.000Z" });
    expect(runtime.streams[0]?.ref.resourceId).toBe(ids.resourceId);
    runtime.streams[0]?.push(out("token=hunter22secret"));
    runtime.streams[0]?.push(out("ready"));
    await until(() => forwarder.buffered === 2);
    await collector.idle();
    expect(await read(first.deploymentId)).toEqual(["token=[redacted]", "ready"]);
    await forwarder.flush();
    expect(fake.batches.flat().map(line => [line.line, line.target.revision])).toEqual([
      ["token=[redacted]", 1],
      ["ready", 1],
    ]);
  });

  test("a new deployment of the resource takes over the capture, and the build reuses its secrets", async () => {
    const runtime = scriptedRuntime();
    collector = createLogCollector({
      store,
      runtime,
      redactor: values => line => values.reduce((text, value) => text.replaceAll(value, "***"), line),
    });
    const first = spec(1);
    await collector.attach(first, { secrets: ["s3cr3t-value"] });
    const second = spec(2);
    const sink = collector.buildSink({ resourceId: ids.resourceId, deploymentId: second.deploymentId });
    sink.write("using s3cr3t-value");
    await collector.attach(second, { secrets: [] });
    expect(collector.captured().get(ids.resourceId)).toBe(second.deploymentId);
    await until(() => runtime.streams.length === 2);
    runtime.streams[1]?.push(out("second"));
    await until(async () => (await read(second.deploymentId))?.length === 1);
    await collector.idle();
    expect(await read(second.deploymentId)).toEqual(["second"]);
    expect(await read(second.deploymentId, "build")).toEqual(["using ***"]);
    expect(await read(first.deploymentId)).toEqual([]);
  });

  test("follows again after the containers stopped, without writing a line twice", async () => {
    const runtime = scriptedRuntime();
    collector = createLogCollector({ store, runtime, retryMs: 5 });
    const deployment = spec(1);
    await collector.attach(deployment, { secrets: [] });
    runtime.streams[0]?.push(out("a", "2026-12-26T10:00:00.100Z"));
    runtime.streams[0]?.push(out("b", "2026-12-26T10:00:00.200Z"));
    runtime.streams[0]?.end();
    await until(() => runtime.streams.length === 2);
    expect(runtime.streams[1]?.options.since).toBe("2026-12-26T10:00:00.200Z");
    runtime.streams[1]?.push(out("b", "2026-12-26T10:00:00.200Z"));
    runtime.streams[1]?.push(out("c", "2026-12-26T10:00:01.000Z"));
    await until(async () => (await read(deployment.deploymentId))?.length === 3);
    expect(await read(deployment.deploymentId)).toEqual(["a", "b", "c"]);
  });

  test("does not capture a deployment with secrets whose values are unknown", async () => {
    const runtime = scriptedRuntime();
    collector = createLogCollector({ store, runtime });
    const deployment = spec(1);
    deployment.secrets = [
      { key: "TOKEN", secretRef: { provider: "acorn", key: "TOKEN" }, target: { kind: "env", name: "TOKEN" } },
    ];
    await collector.attach(deployment);
    expect(runtime.streams).toHaveLength(0);
  });

  test("keeps the logs of the last `revisions` deployments of the resource", async () => {
    const runtime = scriptedRuntime();
    collector = createLogCollector({ store: createFileLogStore({ stateDir, retention: { revisions: 3 } }), runtime });
    const specs = [1, 2, 3, 4].map(spec);
    for (const deployment of specs)
      // oxlint-disable-next-line no-await-in-loop -- one deployment after the other
      await collector.attach(deployment, { secrets: [] });
    await until(async () => (await store.deployments(ids.resourceId)).length <= 3);
    await expect(
      collector.page(specs[0]?.deploymentId ?? "", { resourceId: ids.resourceId, stream: "stdout" })
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await read(specs[1]?.deploymentId ?? "")).toEqual([]);
  });

  test("pages a file by offset", async () => {
    collector = createLogCollector({ store, runtime: scriptedRuntime() });
    const deploymentId = Bun.randomUUIDv7();
    await store.append(
      { resourceId: ids.resourceId, deploymentId },
      Array.from({ length: 5 }, (_, index) => out(`l${index}`))
    );
    const query = { resourceId: ids.resourceId, stream: "stdout" as const };
    expect(await collector.page(deploymentId, { ...query, limit: 2 })).toMatchObject({ nextOffset: 2 });
    const last = await collector.page(deploymentId, { ...query, offset: 4, limit: 2 });
    expect(last.items.map(line => line.line)).toEqual(["l4"]);
    expect(last.nextOffset).toBeUndefined();
    expect((await collector.page(deploymentId, { ...query, tail: 2 })).items.map(line => line.line)).toEqual([
      "l3",
      "l4",
    ]);
  });

  test("captureRuntimeLogs attaches what was applied with its frozen secrets, and detaches on remove", async () => {
    const scripted = scriptedRuntime();
    collector = createLogCollector({
      store,
      runtime: scripted,
      redactor: values => line => values.reduce((text, value) => text.replaceAll(value, "***"), line),
    });
    const fake = createFakeRuntime();
    const runtime = captureRuntimeLogs(fake, collector);
    const deployment = spec(1);
    deployment.secrets = [
      { key: "TOKEN", secretRef: { provider: "acorn", key: "TOKEN" }, target: { kind: "env", name: "TOKEN" } },
    ];
    const ctx = { signal: new AbortController().signal, emit: () => undefined };
    await runtime.apply(deployment, { ...ctx, resolveSecret: { resolve: async () => "frozen-value" } });
    await until(() => scripted.streams.length === 1);
    expect(fake.applied).toHaveLength(1);
    scripted.streams[0]?.push(out("TOKEN=frozen-value"));
    await until(async () => (await read(deployment.deploymentId))?.length === 1);
    expect(await read(deployment.deploymentId)).toEqual(["TOKEN=***"]);

    // A failed apply leaves the capture of the running deployment as it was.
    const failing = captureRuntimeLogs(
      { ...fake, apply: async () => Promise.reject(new Error("compose up failed")) },
      collector
    );
    await expect(failing.apply(spec(2), ctx)).rejects.toThrow("compose up failed");
    expect(collector.captured().get(ids.resourceId)).toBe(deployment.deploymentId);
    scripted.streams[0]?.end();
    await until(() => scripted.streams.length === 2);

    await runtime.remove(
      {
        instanceId: ids.instanceId,
        projectId: ids.projectId,
        environmentId: ids.environmentId,
        resourceId: ids.resourceId,
      },
      { volumes: "per-retention" }
    );
    expect(collector.captured().size).toBe(0);
  });

  test("a sealed capture reads its containers to the end but follows no new ones", async () => {
    const runtime = scriptedRuntime();
    collector = createLogCollector({ store, runtime, retryMs: 5 });
    const deployment = spec(1);
    await collector.attach(deployment, { secrets: [] });
    collector.seal(ids.resourceId);
    runtime.streams[0]?.push(out("last words"));
    runtime.streams[0]?.end();
    await until(async () => (await read(deployment.deploymentId))?.length === 1);
    await Bun.sleep(30);
    expect(runtime.streams).toHaveLength(1);
    collector.unseal(ids.resourceId);
    await until(() => runtime.streams.length === 2);
  });
});
