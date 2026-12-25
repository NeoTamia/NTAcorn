import type { LogChunk } from "./types";

// Docker log streams. Without a TTY the Engine multiplexes stdout and stderr in frames of an 8-byte
// header (stream type, 3 zero bytes, big-endian payload size) followed by the payload. Frames do not
// align with lines nor with the chunks of the HTTP body, so both are buffered here.

const HEADER_SIZE = 8;
const STREAMS: Record<number, LogChunk["stream"]> = { 1: "stdout", 2: "stderr" };

class LineSplitter {
  private readonly decoder = new TextDecoder();
  private pending = "";

  constructor(private readonly stream: LogChunk["stream"]) {}

  push(bytes: Uint8Array): LogChunk[] {
    this.pending += this.decoder.decode(bytes, { stream: true });
    const parts = this.pending.split("\n");
    this.pending = parts.pop() ?? "";
    return parts.map(line => ({ stream: this.stream, line: line.replace(/\r$/, "") }));
  }

  flush(): LogChunk[] {
    const rest = this.pending + this.decoder.decode();
    this.pending = "";
    return rest ? [{ stream: this.stream, line: rest }] : [];
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Splits a Docker log body into lines, demultiplexing it unless the container has a TTY. */
export async function* readLogStream(body: AsyncIterable<Uint8Array>, tty: boolean): AsyncGenerator<LogChunk> {
  if (tty) {
    const splitter = new LineSplitter("stdout");
    for await (const chunk of body) yield* splitter.push(chunk);
    yield* splitter.flush();
    return;
  }
  const splitters = { stdout: new LineSplitter("stdout"), stderr: new LineSplitter("stderr") };
  let buffer: Uint8Array = new Uint8Array(0);
  for await (const chunk of body) {
    buffer = concat(buffer, chunk);
    while (buffer.length >= HEADER_SIZE) {
      const size = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(4);
      if (buffer.length < HEADER_SIZE + size) break;
      // Stream 0 (stdin) never carries output; anything unknown is treated as stdout.
      const stream = STREAMS[buffer[0] ?? 1] ?? "stdout";
      yield* splitters[stream].push(buffer.subarray(HEADER_SIZE, HEADER_SIZE + size));
      buffer = buffer.slice(HEADER_SIZE + size);
    }
  }
  yield* splitters.stdout.flush();
  yield* splitters.stderr.flush();
}

/** Splits the RFC 3339 timestamp Docker prefixes to each line when `timestamps=1`. */
export function splitTimestamp(line: string): { at: string | undefined; text: string } {
  const space = line.indexOf(" ");
  const candidate = space > 0 ? line.slice(0, space) : line;
  const time = Date.parse(candidate);
  if (Number.isNaN(time) || !/^\d{4}-\d{2}-\d{2}T/.test(candidate)) return { at: undefined, text: line };
  return { at: new Date(time).toISOString(), text: space > 0 ? line.slice(space + 1) : "" };
}
