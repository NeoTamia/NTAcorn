import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogLine, LogStream } from "@neotamia/ntacorn-contracts";
import { createFileLogStore, type FileLogStore } from "@/file";

let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "acorn-logs-"));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const resourceId = Bun.randomUUIDv7();
const line = (text: string, stream: LogStream = "stdout", at = new Date().toISOString()): LogLine => ({
  at,
  stream,
  line: text,
});
const lines = (count: number, prefix: string, stream: LogStream = "stdout") =>
  Array.from({ length: count }, (_, index) => line(`${prefix}-${index}`, stream));

async function collect(store: FileLogStore, deploymentId: string, stream: LogStream, range = {}) {
  const read: string[] = [];
  for await (const entry of store.read(deploymentId, stream, range)) read.push(entry.line);
  return read;
}

describe("createFileLogStore", () => {
  test("writes each stream to its file under logs/<resourceId>/<deploymentId>", async () => {
    const store = createFileLogStore({ stateDir });
    const deploymentId = Bun.randomUUIDv7();
    await store.append({ resourceId, deploymentId }, [line("built", "build"), line("out"), line("err", "stderr")]);
    expect((await readdir(join(stateDir, "logs", resourceId, deploymentId))).toSorted()).toEqual([
      "build.log",
      "meta.json",
      "stderr.log",
      "stdout.log",
    ]);
    expect(await collect(store, deploymentId, "build")).toEqual(["built"]);
    expect(await collect(store, deploymentId, "stderr")).toEqual(["err"]);
  });

  test("reads a range by offset and limit, or the tail", async () => {
    const store = createFileLogStore({ stateDir });
    const deploymentId = Bun.randomUUIDv7();
    await store.append({ resourceId, deploymentId }, lines(20, "l"));
    expect(await collect(store, deploymentId, "stdout", { offset: 5, limit: 3 })).toEqual(["l-5", "l-6", "l-7"]);
    expect(await collect(store, deploymentId, "stdout", { tail: 2 })).toEqual(["l-18", "l-19"]);
    expect(await collect(store, deploymentId, "stderr")).toEqual([]);
  });

  test("rotates a file past maxFileBytes and keeps `segments` files", async () => {
    // Each line is about 80 bytes: 1000 bytes hold about 12 of them.
    const store = createFileLogStore({ stateDir, retention: { maxFileBytes: 1000, segments: 3 } });
    const deploymentId = Bun.randomUUIDv7();
    for (let batch = 0; batch < 10; batch += 1)
      // oxlint-disable-next-line no-await-in-loop -- batches in order
      await store.append({ resourceId, deploymentId }, lines(10, `b${batch}`));
    const files = (await readdir(join(stateDir, "logs", resourceId, deploymentId))).filter(name =>
      name.startsWith("stdout")
    );
    expect(files.toSorted()).toEqual(["stdout.log", "stdout.log.1", "stdout.log.2"]);
    const kept = await collect(store, deploymentId, "stdout");
    // The newest lines are kept, in order; the oldest segments were dropped.
    expect(kept.at(-1)).toBe("b9-9");
    expect(kept.length).toBeLessThan(100);
    const written = Array.from({ length: 100 }, (_, index) => `b${Math.floor(index / 10)}-${index % 10}`);
    expect(kept).toEqual(written.slice(written.length - kept.length));
    expect(await collect(store, deploymentId, "stdout", { tail: 15 })).toEqual(kept.slice(-15));
    for (const name of files)
      expect(Bun.file(join(stateDir, "logs", resourceId, deploymentId, name)).size).toBeLessThanOrEqual(1000);
  });

  test("prune keeps the most recent deployments of the resource", async () => {
    let clock = 1_000;
    const store = createFileLogStore({ stateDir, now: () => clock++ });
    const ids = Array.from({ length: 12 }, () => Bun.randomUUIDv7());
    for (const deploymentId of ids)
      // oxlint-disable-next-line no-await-in-loop -- deployments in order
      await store.append({ resourceId, deploymentId }, [line(deploymentId)]);
    const other = Bun.randomUUIDv7();
    await store.append({ resourceId: other, deploymentId: Bun.randomUUIDv7() }, [line("other")]);

    expect(await store.prune(resourceId, 10)).toEqual([ids[1], ids[0]] as string[]);
    expect(await store.deployments(resourceId)).toEqual(ids.slice(2).toReversed());
    expect(await store.deployments(other)).toHaveLength(1);
    await expect(collect(store, ids[0] as string, "stdout")).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A late line of the pruned deployment does not bring it back.
    await store.append({ resourceId, deploymentId: ids[0] as string }, [line("late")]);
    expect(await store.deployments(resourceId)).toHaveLength(10);
  });

  test("ensure counts a deployment without lines, and the target gains its revision", async () => {
    const store = createFileLogStore({ stateDir });
    const deploymentId = Bun.randomUUIDv7();
    await store.ensure({ resourceId, deploymentId });
    expect(await store.deployments(resourceId)).toEqual([deploymentId]);
    await store.ensure({
      resourceId,
      deploymentId,
      projectId: Bun.randomUUIDv7(),
      environmentId: Bun.randomUUIDv7(),
      revision: 4,
    });
    const meta = await Bun.file(join(stateDir, "logs", resourceId, deploymentId, "meta.json")).json();
    expect(meta.target.revision).toBe(4);
    expect(await store.lastLineAt(deploymentId)).toBeUndefined();
    await store.append({ resourceId, deploymentId }, [line("a", "stdout", "2026-12-26T10:00:00.000Z")]);
    await store.append({ resourceId, deploymentId }, [line("b", "stderr", "2026-12-26T10:00:05.000Z")]);
    expect(await store.lastLineAt(deploymentId)).toBe("2026-12-26T10:00:05.000Z");
  });

  test("meta.json keeps the target fields only", async () => {
    const store = createFileLogStore({ stateDir });
    const deploymentId = Bun.randomUUIDv7();
    const request = { resourceId, deploymentId, source: { credential: "ghp_never-written" } };
    await store.ensure(request);
    const text = await Bun.file(join(stateDir, "logs", resourceId, deploymentId, "meta.json")).text();
    expect(text).not.toContain("ghp_never-written");
    expect(JSON.parse(text).target).toEqual({ resourceId, deploymentId });
  });

  test("refuses ids that are not plain path segments", async () => {
    const store = createFileLogStore({ stateDir });
    await expect(store.append({ resourceId: "../etc", deploymentId: "x" }, [line("a")])).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
