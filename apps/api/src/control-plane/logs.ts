import { join } from "node:path";
import type { LogLine } from "@neotamia/ntacorn-contracts";

// Server-sent events of GET /deployments/:id/logs. Each event is a bare `data:` line holding one
// LogLine as JSON (no `event:` field), which is what the CLI and Eden read. The stream ends when the
// source does; a failure is reported as an SSE comment (`: error <CODE>`), which clients ignore.

const encoder = new TextEncoder();

export function sseResponse(
  source: (signal: AbortSignal) => AsyncIterable<LogLine>,
  headers: Record<string, string> = {}
) {
  const abort = new AbortController();
  let iterator: AsyncIterator<LogLine> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start() {
      iterator = source(abort.signal)[Symbol.asyncIterator]();
    },
    async pull(controller) {
      try {
        const next = await iterator?.next();
        if (!next || next.done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(next.value)}\n\n`));
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
            ? error.code
            : "INTERNAL_ERROR";
        controller.enqueue(encoder.encode(`: error ${/^[A-Z_]+$/.test(code) ? code : "INTERNAL_ERROR"}\n\n`));
        controller.close();
      }
    },
    async cancel() {
      abort.abort();
      await iterator?.return?.();
    },
  });
  return new Response(stream, {
    headers: {
      ...headers,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
}

/** Path the workspace writes the build log to (see worker/workspace.ts). */
export const buildLogPath = (stateDir: string, deploymentId: string): string =>
  join(stateDir, "deployments", deploymentId, "build.log");

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * Lines of a build log. With `follow`, keeps reading as the file grows until `finished()` is true,
 * then reads what was written meanwhile and stops.
 */
export async function* buildLogLines(
  path: string,
  options: { follow: boolean; finished: () => Promise<boolean>; signal: AbortSignal; pollMs?: number }
): AsyncGenerator<LogLine> {
  const decoder = new TextDecoder();
  let offset = 0;
  let pending = "";
  const line = (text: string): LogLine => ({ at: new Date().toISOString(), stream: "build", line: text });
  while (!options.signal.aborted) {
    const done = !options.follow || (await options.finished());
    const file = Bun.file(path);
    const size = (await file.exists()) ? file.size : 0;
    if (size > offset) {
      // Decoding in stream mode keeps a UTF-8 sequence split across two reads intact.
      pending += decoder.decode(await file.slice(offset, size).bytes(), { stream: true });
      offset = size;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const text of lines) yield line(text.replace(/\r$/, ""));
    }
    if (done) break;
    await wait(options.pollMs ?? 500, options.signal);
  }
  pending += decoder.decode();
  if (pending) yield line(pending);
}
