import { AcornError } from "@neotamia/ntacorn-contracts";

// Server-sent events of the agent: one `data:` line of JSON per message (JSON never holds a raw line
// break), an `id:` when the message has one (the operation `seq`), and a comment every few seconds
// (`: ping`, at most every 15 s: the agent client reconnects after 60 s of silence) so that idle
// streams survive proxies and half-open connections are noticed. A failure after the stream started ends it with an
// `event: error` message carrying the stable code, never a raw message.

export interface SseMessage {
  id?: number | undefined;
  event?: string | undefined;
  data: unknown;
}

export const SSE_KEEPALIVE_MS = 15_000;

const encoder = new TextEncoder();

export function formatSse(message: SseMessage): string {
  const lines: string[] = [];
  if (message.id !== undefined) lines.push(`id: ${message.id}`);
  if (message.event !== undefined) lines.push(`event: ${message.event}`);
  lines.push(`data: ${JSON.stringify(message.data)}`);
  return `${lines.join("\n")}\n\n`;
}

function errorData(error: unknown): { code: string; message: string } {
  return error instanceof AcornError
    ? { code: error.code, message: error.message }
    : { code: "INTERNAL_ERROR", message: "The stream failed on the agent" };
}

/** A text/event-stream response that pulls `source` until it ends or the client goes away. */
export function sseResponse(
  source: AsyncIterable<SseMessage>,
  signal: AbortSignal,
  keepAliveMs: number = SSE_KEEPALIVE_MS
): Response {
  const iterator = source[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stop = () => {
    closed = true;
    clearInterval(timer);
    void iterator.return?.()?.catch(() => undefined);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (!closed) controller.enqueue(encoder.encode(text));
      };
      timer = setInterval(() => send(": ping\n\n"), keepAliveMs);
      signal.addEventListener("abort", stop, { once: true });
      void (async () => {
        try {
          for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- messages are sent in order, one at a time
            const next = await iterator.next();
            // `closed` turns true when the client goes away, while next() was pending.
            if (next.done || closed) break;
            send(formatSse(next.value));
          }
        } catch (error) {
          send(formatSse({ event: "error", data: errorData(error) }));
        } finally {
          stop();
          try {
            controller.close();
          } catch {
            // Already cancelled by the client.
          }
        }
      })();
    },
    cancel: stop,
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
