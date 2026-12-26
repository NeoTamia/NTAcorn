import {
  AGENT_TERMINAL_PATHS,
  AcornError,
  AgentTerminalEventSchema,
  AgentTerminalOpenResultSchema,
  parseWith,
  type AgentTerminalOpenBody,
  type RuntimeResourceRef,
  type TerminalChannel,
  type TerminalOpenOptions,
} from "@neotamia/ntacorn-contracts";
import { invalidAnswer, problemError, transportError } from "./errors";
import { readSse, type SseItem } from "./sse";

// The terminal of a remote server (M4-E): the agent holds the exec; this client opens it, reads its
// output as server-sent events (base64 chunks, then `exit`) and sends input and resizes as short
// calls, one after the other so that keystrokes keep their order. Closing aborts the stream, which
// makes the agent close the session, and deletes it.

export interface RemoteTerminalOptions {
  endpoint: string;
  fetch: typeof fetch;
  requestTimeoutMs: number;
}

/** Problems of the agent that keep their own code: the user can act on them. */
const PASSED_THROUGH = new Set(["RESOURCE_NOT_RUNNING", "RUNTIME_UNAVAILABLE", "VALIDATION_ERROR"]);

async function failure(response: Response): Promise<AcornError> {
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const error = problemError(response.status, body);
  const agentCode = error.details?.agentCode;
  if (typeof agentCode === "string" && PASSED_THROUGH.has(agentCode)) {
    const detail = (body as { detail?: unknown } | undefined)?.detail;
    return new AcornError(
      agentCode as "RESOURCE_NOT_RUNNING",
      typeof detail === "string" && detail.length <= 300 ? detail : error.message
    );
  }
  return error;
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export async function openRemoteTerminal(
  options: RemoteTerminalOptions,
  ref: RuntimeResourceRef,
  open: TerminalOpenOptions
): Promise<TerminalChannel> {
  const { endpoint, fetch: fetcher, requestTimeoutMs } = options;
  const path = (template: string, sessionId: string) =>
    `${endpoint}${template.replace(":sessionId", encodeURIComponent(sessionId))}`;

  async function call(url: string, method: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await fetcher(url, {
        method,
        signal: AbortSignal.timeout(requestTimeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      });
    } catch (error) {
      throw transportError(error);
    }
    if (!response.ok) throw await failure(response);
    return response;
  }

  /** A call whose answer carries nothing to read. */
  const send = (url: string, method: string, payload?: unknown): Promise<void> =>
    call(url, method, payload).then(answer => void answer.body?.cancel().catch(() => undefined));

  const body: AgentTerminalOpenBody = {
    ...ref,
    cols: open.size.cols,
    rows: open.size.rows,
    ...(open.service === undefined ? {} : { service: open.service }),
  };
  const opened = await call(`${endpoint}${AGENT_TERMINAL_PATHS.sessions}`, "POST", body);
  const parsed = parseWith(AgentTerminalOpenResultSchema, undefined, await opened.json().catch(() => undefined));
  if (!parsed.ok) throw invalidAnswer("terminal session");
  const { sessionId } = parsed.value;

  const controller = new AbortController();
  let response: Response;
  try {
    response = await fetcher(path(AGENT_TERMINAL_PATHS.output, sessionId), {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
  } catch (error) {
    throw transportError(error);
  }
  if (!response.ok) throw await failure(response);
  if (!response.body) throw invalidAnswer("terminal stream");
  const stream = response.body;

  let resolveExit: (value: { exitCode?: number | undefined }) => void = () => undefined;
  const exited = new Promise<{ exitCode?: number | undefined }>(resolve => (resolveExit = resolve));
  let closed = false;

  async function* output(): AsyncGenerator<Uint8Array> {
    const items = readSse(stream);
    let exitCode: number | undefined;
    try {
      for (;;) {
        let next: IteratorResult<SseItem, void>;
        try {
          // oxlint-disable-next-line no-await-in-loop -- one event after the other
          next = await items.next();
        } catch {
          return;
        }
        if (next.done) return;
        if (next.value.type !== "message") continue;
        let data: unknown;
        try {
          data = JSON.parse(next.value.data);
        } catch {
          return;
        }
        const event = parseWith(AgentTerminalEventSchema, undefined, data);
        if (!event.ok) return;
        if (event.value.type === "exit") {
          exitCode = event.value.exitCode;
          return;
        }
        yield new Uint8Array(Buffer.from(event.value.data, "base64"));
      }
    } finally {
      closed = true;
      controller.abort();
      await items.return(undefined);
      resolveExit(exitCode === undefined ? {} : { exitCode });
    }
  }

  // Input and resizes in order: each waits for the previous one.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (work: () => Promise<unknown>): Promise<void> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next.then(() => undefined);
  };

  return {
    output: output(),
    exited,
    write: data => enqueue(() => send(path(AGENT_TERMINAL_PATHS.input, sessionId), "POST", { data: base64(data) })),
    resize: size => enqueue(() => send(path(AGENT_TERMINAL_PATHS.resize, sessionId), "POST", size)),
    async close() {
      if (closed) return;
      closed = true;
      controller.abort();
      // The agent closes the session when its stream goes; the delete makes it immediate.
      await send(path(AGENT_TERMINAL_PATHS.session, sessionId), "DELETE").catch(() => undefined);
      resolveExit({});
    },
  };
}
