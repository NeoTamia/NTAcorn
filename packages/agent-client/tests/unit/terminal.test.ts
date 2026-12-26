import { describe, expect, test } from "bun:test";
import { AGENT_TERMINAL_PATHS, AcornError } from "@neotamia/ntacorn-contracts";
import { openRemoteTerminal } from "@/terminal";

const ref = {
  instanceId: "0194f5a0-0000-7000-8000-0000000000dd",
  projectId: "0194f5a0-0000-7000-8000-000000000001",
  environmentId: "0194f5a0-0000-7000-8000-000000000002",
  resourceId: "0194f5a0-0000-7000-8000-000000000003",
  serverId: "0194f5a0-0000-7000-8000-0000000000ee",
};
const sessionId = "0194f5a0-0000-7000-8000-0000000000aa";
const encoder = new TextEncoder();

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A fake agent: answers the terminal routes, records the calls and streams `events` as SSE. */
function fakeAgent(events: string[], options: { openStatus?: number; openBody?: unknown } = {}) {
  const calls: Call[] = [];
  let push: ((text: string) => void) | undefined;
  let end: (() => void) | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body });
    if (url.pathname === AGENT_TERMINAL_PATHS.sessions) {
      return Response.json(options.openBody ?? { sessionId }, { status: options.openStatus ?? 201 });
    }
    if (url.pathname.endsWith("/output")) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          push = text => controller.enqueue(encoder.encode(text));
          end = () => controller.close();
          for (const event of events) push(`data: ${event}\n\n`);
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.error(new DOMException("aborted", "AbortError"));
            } catch {
              // Already closed.
            }
          });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ status: "accepted" }, { status: 202 });
  }) as typeof fetch;
  return { calls, fetcher, push: (text: string) => push?.(text), end: () => end?.() };
}

const output = (text: string) => JSON.stringify({ type: "output", data: Buffer.from(text).toString("base64") });

describe("openRemoteTerminal", () => {
  test("opens the session, decodes the output and resolves the exit code", async () => {
    const agent = fakeAgent([output("hello "), output("world"), JSON.stringify({ type: "exit", exitCode: 3 })]);
    const channel = await openRemoteTerminal(
      { endpoint: "https://agent", fetch: agent.fetcher, requestTimeoutMs: 1000 },
      ref,
      { size: { cols: 100, rows: 30 }, service: "web" }
    );
    expect(agent.calls[0]).toEqual({
      method: "POST",
      path: AGENT_TERMINAL_PATHS.sessions,
      body: { ...ref, cols: 100, rows: 30, service: "web" },
    });
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of channel.output) text += decoder.decode(chunk);
    expect(text).toBe("hello world");
    expect(await channel.exited).toEqual({ exitCode: 3 });
  });

  test("sends input and resizes in order, then deletes the session on close", async () => {
    const agent = fakeAgent([]);
    const channel = await openRemoteTerminal(
      { endpoint: "https://agent", fetch: agent.fetcher, requestTimeoutMs: 1000 },
      ref,
      { size: { cols: 80, rows: 24 } }
    );
    await Promise.all([
      channel.write(encoder.encode("ls\r")),
      channel.resize({ cols: 120, rows: 40 }),
      channel.write(encoder.encode("exit\r")),
    ]);
    await channel.close();
    const rest = agent.calls.slice(2).map(call => [call.method, call.path.split("/").pop(), call.body]);
    expect(rest).toEqual([
      ["POST", "input", { data: Buffer.from("ls\r").toString("base64") }],
      ["POST", "resize", { cols: 120, rows: 40 }],
      ["POST", "input", { data: Buffer.from("exit\r").toString("base64") }],
      ["DELETE", sessionId, undefined],
    ]);
    expect(await channel.exited).toEqual({});
  });

  test("keeps RESOURCE_NOT_RUNNING from the agent", async () => {
    const agent = fakeAgent([], {
      openStatus: 409,
      openBody: { code: "RESOURCE_NOT_RUNNING", title: "Resource not running", detail: "No running container" },
    });
    const opening = openRemoteTerminal(
      { endpoint: "https://agent", fetch: agent.fetcher, requestTimeoutMs: 1000 },
      ref,
      {
        size: { cols: 80, rows: 24 },
      }
    );
    await expect(opening).rejects.toBeInstanceOf(AcornError);
    await expect(opening).rejects.toMatchObject({ code: "RESOURCE_NOT_RUNNING", message: "No running container" });
  });

  test("any other problem is AGENT_REJECTED", async () => {
    const agent = fakeAgent([], { openStatus: 500, openBody: { code: "INTERNAL_ERROR", title: "Boom" } });
    const opening = openRemoteTerminal(
      { endpoint: "https://agent", fetch: agent.fetcher, requestTimeoutMs: 1000 },
      ref,
      {
        size: { cols: 80, rows: 24 },
      }
    );
    await expect(opening).rejects.toMatchObject({ code: "AGENT_REJECTED" });
  });
});
