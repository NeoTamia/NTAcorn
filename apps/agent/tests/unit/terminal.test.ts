import { describe, expect, test } from "bun:test";
import { AGENT_TERMINAL_PATHS, type TerminalChannel, type TerminalSize } from "@neotamia/ntacorn-contracts";
import { createAgentApp } from "@/app";
import { silentLog } from "@/logger";
import type { AgentService } from "@/service";
import { createByteQueue, createTerminalSessions, type OpenTerminal } from "@/terminal";

const instanceId = "0194f5a0-0000-7000-8000-0000000000dd";
const serverId = "0194f5a0-0000-7000-8000-0000000000ee";
const ref = {
  instanceId,
  projectId: "0194f5a0-0000-7000-8000-000000000001",
  environmentId: "0194f5a0-0000-7000-8000-000000000002",
  resourceId: "0194f5a0-0000-7000-8000-000000000003",
};

/** A process that echoes its input and exits on `exit\r`. */
function echoTerminal() {
  const writes: string[] = [];
  const sizes: TerminalSize[] = [];
  let closed = 0;
  const open: OpenTerminal = async () => {
    const output = createByteQueue();
    const { promise: exited, resolve: resolveExit } = Promise.withResolvers<{ exitCode?: number }>();
    const channel: TerminalChannel = {
      output,
      exited,
      async write(data) {
        const text = new TextDecoder().decode(data);
        writes.push(text);
        output.push(data);
        if (text === "exit\r") {
          output.end();
          resolveExit({ exitCode: 0 });
        }
      },
      async resize(size) {
        sizes.push(size);
      },
      async close() {
        closed += 1;
        output.end();
        resolveExit({});
      },
    };
    return channel;
  };
  return { open, writes, sizes, closed: () => closed };
}

const service = new Proxy({} as AgentService, { get: () => async () => undefined });

function json(method: string, path: string, body?: unknown, signal?: AbortSignal): Request {
  return new Request(`http://agent${path}`, {
    method,
    signal,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

describe("agent terminal sessions", () => {
  test("open, stream, input, resize, then exit", async () => {
    const terminal = echoTerminal();
    const terminals = createTerminalSessions({ open: terminal.open, instanceId, serverId, log: silentLog });
    const app = createAgentApp({ service, terminals });

    const opened = await app.handle(json("POST", AGENT_TERMINAL_PATHS.sessions, { ...ref, cols: 80, rows: 24 }));
    expect(opened.status).toBe(201);
    const { sessionId } = (await opened.json()) as { sessionId: string };
    const at = (template: string) => template.replace(":sessionId", sessionId);

    const stream = await app.handle(json("GET", at(AGENT_TERMINAL_PATHS.output)));
    expect(stream.headers.get("content-type")).toStartWith("text/event-stream");
    const second = await app.handle(json("GET", at(AGENT_TERMINAL_PATHS.output)));
    expect(second.status).toBe(409);

    const resized = await app.handle(json("POST", at(AGENT_TERMINAL_PATHS.resize), { cols: 100, rows: 30 }));
    expect(resized.status).toBe(202);
    for (const text of ["echo hi\r", "exit\r"]) {
      // oxlint-disable-next-line no-await-in-loop -- keystrokes are sent in order
      const sent = await app.handle(
        json("POST", at(AGENT_TERMINAL_PATHS.input), { data: Buffer.from(text).toString("base64") })
      );
      expect(sent.status).toBe(202);
    }

    const events = (await stream.text())
      .split("\n")
      .filter(line => line.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)) as { type: string; data?: string; exitCode?: number });
    const text = events
      .filter(event => event.type === "output")
      .map(event => Buffer.from(event.data ?? "", "base64").toString())
      .join("");
    expect(text).toBe("echo hi\rexit\r");
    expect(events.at(-1)).toEqual({ type: "exit", exitCode: 0 });
    expect(terminal.sizes).toEqual([{ cols: 100, rows: 30 }]);

    // The session went with its stream.
    const gone = await app.handle(json("POST", at(AGENT_TERMINAL_PATHS.resize), { cols: 1, rows: 1 }));
    expect(gone.status).toBe(404);
  });

  test("refuses a reference of another instance or server", async () => {
    const terminals = createTerminalSessions({ open: echoTerminal().open, instanceId, serverId, log: silentLog });
    const app = createAgentApp({ service, terminals });
    const other = await app.handle(
      json("POST", AGENT_TERMINAL_PATHS.sessions, { ...ref, instanceId: serverId, cols: 80, rows: 24 })
    );
    expect(other.status).toBe(422);
    const elsewhere = await app.handle(
      json("POST", AGENT_TERMINAL_PATHS.sessions, { ...ref, serverId: instanceId, cols: 80, rows: 24 })
    );
    expect(elsewhere.status).toBe(422);
  });

  test("closes a session idle for too long", async () => {
    const terminal = echoTerminal();
    const terminals = createTerminalSessions({
      open: terminal.open,
      instanceId,
      serverId,
      idleTimeoutMs: 50,
      log: silentLog,
    });
    const app = createAgentApp({ service, terminals });
    const opened = await app.handle(json("POST", AGENT_TERMINAL_PATHS.sessions, { ...ref, cols: 80, rows: 24 }));
    const { sessionId } = (await opened.json()) as { sessionId: string };
    const stream = await app.handle(json("GET", AGENT_TERMINAL_PATHS.output.replace(":sessionId", sessionId)));
    const body = await stream.text();
    expect(body).toContain('"type":"exit"');
    expect(terminal.closed()).toBe(1);
  });

  test("an agent without terminals refuses them", async () => {
    const app = createAgentApp({ service });
    const response = await app.handle(json("POST", AGENT_TERMINAL_PATHS.sessions, { ...ref, cols: 80, rows: 24 }));
    expect(response.status).toBe(501);
  });
});
