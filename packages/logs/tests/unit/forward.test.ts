import { afterEach, describe, expect, test } from "bun:test";
import type { ForwardedLogLine } from "@neotamia/ntacorn-contracts";
import { createFakeLogForwarder } from "@neotamia/ntacorn-test-utils";
import { createFakeLoki, createFakeOtlp, type FakeHttpService } from "@neotamia/ntacorn-test-utils/services";
import {
  createBatchingForwarder,
  createLokiForwarder,
  createOtlpForwarder,
  parseForwarderSettings,
  type BatchingForwarder,
} from "@/forward";

const target = {
  projectId: Bun.randomUUIDv7(),
  environmentId: Bun.randomUUIDv7(),
  resourceId: Bun.randomUUIDv7(),
  deploymentId: Bun.randomUUIDv7(),
  revision: 3,
};
const line = (index: number, stream: "stdout" | "stderr" = "stdout"): ForwardedLogLine => ({
  at: new Date(Date.UTC(2026, 11, 26, 10, 0, 0, index)).toISOString(),
  stream,
  service: "web",
  line: `line ${index}`,
  target,
});

const opened: (BatchingForwarder | FakeHttpService)[] = [];
afterEach(async () => {
  for (const item of opened.splice(0))
    if ("close" in item) await item.close();
    else await item.stop();
});

describe("createBatchingForwarder", () => {
  test("pushes a full batch of maxLines at once, the rest on the tick", async () => {
    const fake = createFakeLogForwarder();
    const batching = createBatchingForwarder(fake, { intervalMs: 60_000, maxLines: 500 });
    opened.push(batching);
    for (let index = 0; index < 1_200; index += 1) batching.write(line(index));
    await Bun.sleep(20);
    expect(fake.batches.map(batch => batch.length)).toEqual([500, 500]);
    await batching.flush();
    expect(fake.batches.map(batch => batch.length)).toEqual([500, 500, 200]);
    expect(fake.batches.flat().map(entry => entry.line)).toEqual(Array.from({ length: 1_200 }, (_, i) => `line ${i}`));
  });

  test("pushes every interval while lines wait", async () => {
    const fake = createFakeLogForwarder();
    const batching = createBatchingForwarder(fake, { intervalMs: 30, maxLines: 500 });
    opened.push(batching);
    batching.write(line(1));
    batching.write(line(2));
    expect(fake.batches).toHaveLength(0);
    await Bun.sleep(80);
    expect(fake.batches).toEqual([[line(1), line(2)]]);
  });

  test("keeps the lines of a refused batch, bounded, and counts what it drops", async () => {
    const fake = createFakeLogForwarder();
    const errors: string[] = [];
    const batching = createBatchingForwarder(fake, {
      intervalMs: 60_000,
      maxLines: 10,
      bufferLines: 25,
      onError: (_error, kind) => errors.push(kind),
    });
    opened.push(batching);
    fake.failNext(1);
    for (let index = 0; index < 10; index += 1) batching.write(line(index));
    await Bun.sleep(20);
    expect(errors).toEqual(["loki"]);
    expect(batching.buffered).toBe(10);
    for (let index = 10; index < 40; index += 1) batching.write(line(index));
    // 40 lines written into a buffer of 25: the 15 oldest went.
    expect(batching.dropped).toBe(15);
    await batching.flush();
    expect(fake.batches.flat().map(entry => entry.line)).toEqual(
      Array.from({ length: 25 }, (_, i) => `line ${i + 15}`)
    );
  });

  test("close pushes what is left and ignores later writes", async () => {
    const fake = createFakeLogForwarder();
    const batching = createBatchingForwarder(fake, { intervalMs: 60_000 });
    batching.write(line(1));
    await batching.close();
    batching.write(line(2));
    expect(fake.batches).toEqual([[line(1)]]);
  });
});

describe("createLokiForwarder", () => {
  test("pushes streams labelled with the target, in time order", async () => {
    const loki = createFakeLoki();
    opened.push(loki);
    const forwarder = createLokiForwarder({
      kind: "loki",
      url: `${loki.url}/`,
      tenantId: "acme",
      labels: { node: "n1" },
    });
    await forwarder.push([line(2), line(1), line(3, "stderr")]);
    expect(loki.requests[0]?.headers["x-scope-orgid"]).toBe("acme");
    const [stdout, stderr] = loki.pushes[0] ?? [];
    expect(stdout?.stream).toEqual({
      node: "n1",
      source: "ntacorn",
      project_id: target.projectId,
      environment_id: target.environmentId,
      resource_id: target.resourceId,
      revision: "3",
      stream: "stdout",
      service: "web",
    });
    expect(stdout?.values.map(([, text]) => text)).toEqual(["line 1", "line 2"]);
    expect(stdout?.values[0]?.[0]).toBe(`${BigInt(Date.parse(line(1).at)) * 1_000_000n}`);
    expect(stderr?.values).toHaveLength(1);
  });

  test("throws on a refused batch, without the backend's message", async () => {
    const loki = createFakeLoki();
    opened.push(loki);
    loki.failNext(1, 500);
    const forwarder = createLokiForwarder({ kind: "loki", url: loki.url });
    await expect(forwarder.push([line(1)])).rejects.toMatchObject({
      code: "RUNTIME_UNAVAILABLE",
      message: "The loki backend refused the batch (HTTP 500)",
    });
  });

  test("refuses invalid label names", () => {
    expect(() => createLokiForwarder({ kind: "loki", url: "http://loki", labels: { "bad-name": "x" } })).toThrow();
  });
});

describe("createOtlpForwarder", () => {
  test("exports one resource per deployment with its attributes", async () => {
    const otlp = createFakeOtlp();
    opened.push(otlp);
    const forwarder = createOtlpForwarder({ kind: "otlp", url: otlp.url, headers: { authorization: "Bearer t" } });
    await forwarder.push([line(1), line(2, "stderr")]);
    expect(otlp.requests[0]?.headers.authorization).toBe("Bearer t");
    expect(otlp.lines()).toEqual(["line 1", "line 2"]);
    const [resource] = otlp.exports[0] as { resource: { attributes: { key: string; value: unknown }[] } }[];
    expect(resource?.resource.attributes).toContainEqual({ key: "ntacorn.revision", value: { intValue: "3" } });
    expect(resource?.resource.attributes).toContainEqual({
      key: "ntacorn.deployment.id",
      value: { stringValue: target.deploymentId },
    });
  });
});

describe("parseForwarderSettings", () => {
  test("accepts one setting or a list, and names the faulty entry only", () => {
    expect(parseForwarderSettings('{"kind":"loki","url":"http://loki:3100"}')).toEqual([
      { kind: "loki", url: "http://loki:3100" },
    ]);
    expect(parseForwarderSettings('[{"kind":"otlp","url":"https://otel"}]')).toHaveLength(1);
    expect(() => parseForwarderSettings('[{"kind":"otlp","url":"ftp://secret-host"}]')).toThrow(
      "The log forwarder 1 of the file is invalid"
    );
    expect(() => parseForwarderSettings("not json")).toThrow("not valid JSON");
  });
});
