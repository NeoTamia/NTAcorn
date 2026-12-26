import { stat } from "node:fs/promises";
import type { LogLine } from "@neotamia/ntacorn-contracts";

// Reading the JSON lines of the log files, oldest segment first. A line that does not parse (the
// last one of a file written when the process died) still counts for offsets but is skipped.

const TAIL_CHUNK = 65_536;

function parse(text: string): LogLine | undefined {
  if (text === "") return undefined;
  try {
    const value = JSON.parse(text) as Partial<LogLine>;
    return typeof value.at === "string" && typeof value.line === "string" && typeof value.stream === "string"
      ? (value as LogLine)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Raw lines of one file, streamed. */
async function* rawLines(path: string): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of Bun.file(path).stream()) {
    pending += decoder.decode(chunk, { stream: true });
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    yield* parts;
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

/** Lines `offset` to `offset + limit` of the files taken as one. */
export async function* readLines(files: string[], offset: number, limit: number | undefined): AsyncGenerator<LogLine> {
  let index = 0;
  let taken = 0;
  for (const file of files)
    for await (const text of rawLines(file)) {
      if (limit !== undefined && taken >= limit) return;
      if (index++ < offset) continue;
      taken += 1;
      const line = parse(text);
      if (line) yield line;
    }
}

/** The last `count` lines of one file, read backwards in chunks. */
async function tailOf(path: string, count: number): Promise<string[]> {
  if (count <= 0) return [];
  const size = await stat(path).then(
    info => info.size,
    () => 0
  );
  const file = Bun.file(path);
  let end = size;
  let rest = new Uint8Array(0);
  const lines: string[] = [];
  const decoder = new TextDecoder();
  while (end > 0 && lines.length < count) {
    const start = Math.max(0, end - TAIL_CHUNK);
    // oxlint-disable-next-line no-await-in-loop -- each chunk is read only when the previous one was short
    const chunk = await file.slice(start, end).bytes();
    const joined = new Uint8Array(chunk.length + rest.length);
    joined.set(chunk);
    joined.set(rest, chunk.length);
    end = start;
    // Splitting on the newline byte keeps a multi-byte character whole: 0x0a never occurs inside one.
    let cut = joined.length;
    for (let position = joined.length - 1; position >= 0; position -= 1) {
      if (joined[position] !== 0x0a) continue;
      if (position + 1 < cut) lines.push(decoder.decode(joined.subarray(position + 1, cut)));
      cut = position;
      if (lines.length >= count) break;
    }
    rest = joined.slice(0, cut);
  }
  if (end === 0 && rest.length > 0 && lines.length < count) lines.push(decoder.decode(rest));
  return lines.slice(0, count).toReversed();
}

/** The last `count` lines of the files taken as one, oldest first. */
export async function readTail(files: string[], count: number): Promise<LogLine[]> {
  const texts: string[] = [];
  for (const file of files.toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- older segments only when the newer ones are short
    const lines = await tailOf(file, count - texts.length);
    texts.unshift(...lines);
    if (texts.length >= count) break;
  }
  return texts.flatMap(text => parse(text) ?? []);
}
