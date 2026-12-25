import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { EngineError, createEngineClient, readLogStream, splitTimestamp, type EngineClient } from "@/engine";

// The Engine API client against a small HTTP server on a Unix socket: wire format, errors, streams.

function frame(stream: 1 | 2, text: string): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode(text);
  const out = new Uint8Array(8 + payload.length);
  out[0] = stream;
  new DataView(out.buffer).setUint32(4, payload.length);
  out.set(payload, 8);
  return out;
}

async function* chunks(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  yield* parts;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const socketPath = join(tmpdir(), `acorn-engine-${crypto.randomUUID()}.sock`);
const requests: { method: string; path: string; search: string; body: string }[] = [];
let server: ReturnType<typeof Bun.serve>;
let engine: EngineClient;

beforeAll(() => {
  server = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname, search: url.search, body: await request.text() });
      if (url.pathname === "/_ping") return new Response("OK");
      if (url.pathname === "/networks/missing")
        return Response.json({ message: "network missing not found" }, { status: 404 });
      if (url.pathname === "/networks/create") return Response.json({ message: "conflict" }, { status: 409 });
      if (url.pathname === "/networks") return Response.json([{ Id: "n1", Name: "acorn-e-1", Labels: {} }]);
      if (url.pathname === "/volumes") return Response.json({ Volumes: null });
      if (url.pathname === "/containers/c1/json")
        return Response.json({ Id: "c1", Config: { Labels: {}, Tty: false } });
      if (url.pathname === "/containers/c1/logs")
        return new Response(
          new Blob([
            frame(1, "2026-12-25T06:00:00.123456789Z hello\n2026-12-25T06:00:01Z wor"),
            frame(1, "ld\n"),
            frame(2, "oops\n"),
          ])
        );
      if (url.pathname === "/images/create")
        return new Response(`{"status":"Pulling"}\n{"error":"pull access denied for nope"}\n`);
      return Response.json({ message: "boom" }, { status: 500 });
    },
  });
  engine = createEngineClient({ socketPath });
});

afterAll(async () => {
  await server.stop(true);
  await rm(socketPath, { force: true });
});

describe("engine client", () => {
  test("pings over the Unix socket", async () => {
    await engine.ping();
    expect(requests.at(-1)).toMatchObject({ method: "GET", path: "/_ping" });
  });

  test("encodes filters as JSON", async () => {
    const networks = await engine.listNetworks({ label: ["re.neotamia.acorn.managed=true"] });
    expect(networks).toHaveLength(1);
    const search = new URLSearchParams(requests.at(-1)?.search);
    expect(JSON.parse(search.get("filters") ?? "")).toEqual({ label: ["re.neotamia.acorn.managed=true"] });
  });

  test("maps 404 to null on inspect", async () => {
    expect(await engine.inspectNetwork("missing")).toBeNull();
  });

  test("throws EngineError with the daemon reason otherwise", async () => {
    const error = await engine.createNetwork({ Name: "x", Labels: {} }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EngineError);
    expect(error).toMatchObject({ status: 409, reason: "conflict", operation: "network create" });
    expect(JSON.parse(requests.at(-1)?.body ?? "")).toEqual({ Name: "x", Labels: {} });
  });

  test("treats a null volume list as empty", async () => {
    expect(await engine.listVolumes()).toEqual([]);
  });

  test("reports pull errors carried by the progress stream", async () => {
    const error = await engine.pullImage("nope").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ operation: "image pull", reason: "pull access denied for nope" });
  });

  test("demultiplexes container logs", async () => {
    const lines = await collect(engine.containerLogs("c1", { timestamps: true }));
    expect(lines).toEqual([
      { stream: "stdout", line: "2026-12-25T06:00:00.123456789Z hello" },
      { stream: "stdout", line: "2026-12-25T06:00:01Z world" },
      { stream: "stderr", line: "oops" },
    ]);
    expect(new URLSearchParams(requests.at(-1)?.search).get("timestamps")).toBe("1");
  });

  test("reports an unreachable daemon as RUNTIME_UNAVAILABLE", async () => {
    const offline = createEngineClient({ socketPath: join(tmpdir(), `acorn-missing-${crypto.randomUUID()}.sock`) });
    const error = await offline.ping().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcornError);
    expect(error).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });
});

describe("log streams", () => {
  test("reassembles frames split across chunks", async () => {
    const whole = frame(2, "split line\n");
    const lines = await collect(readLogStream(chunks(whole.slice(0, 5), whole.slice(5, 11), whole.slice(11)), false));
    expect(lines).toEqual([{ stream: "stderr", line: "split line" }]);
  });

  test("reads TTY streams as plain stdout", async () => {
    const text = new TextEncoder().encode("a\r\nb");
    expect(await collect(readLogStream(chunks(text), true))).toEqual([
      { stream: "stdout", line: "a" },
      { stream: "stdout", line: "b" },
    ]);
  });

  test("splits Docker timestamps", () => {
    expect(splitTimestamp("2026-12-25T06:00:00.123456789Z hello world")).toEqual({
      at: "2026-12-25T06:00:00.123Z",
      text: "hello world",
    });
    expect(splitTimestamp("no timestamp")).toEqual({ at: undefined, text: "no timestamp" });
  });
});
