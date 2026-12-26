import { join } from "node:path";
import {
  AcornError,
  type AgentClient,
  type DeploymentSecretStore,
  type LogLine,
  type RuntimeResourceRef,
} from "@neotamia/ntacorn-contracts";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";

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

// File logs of a revision (lot AB, M5-E): the agent of the resource's server keeps the build and
// runtime output of the last deployments of each resource (GET /v1/deployments/:id/logs). The
// runtime stream of the active deployment, followed, stays the live output of its containers.

/** Lines of runtime file logs returned without `tail`. */
export const DEFAULT_RUNTIME_TAIL = 1000;
/** Lines of the live output of the active deployment, as before M5. */
const LIVE_TAIL = 500;
const PAGE_LINES = 1000;

type FileLogs = NonNullable<AgentClient["readDeploymentLogs"]>;
type FileRef = RuntimeResourceRef & { deploymentId: string };

/** Lines sorted by time, the order of `lines` kept between equal times. */
export function mergeByTime(...streams: LogLine[][]): LogLine[] {
  return streams
    .flat()
    .map((line, index) => ({ line, index }))
    .toSorted((a, b) => (a.line.at < b.line.at ? -1 : a.line.at > b.line.at ? 1 : a.index - b.index))
    .map(entry => entry.line);
}

/** The last `tail` runtime lines of a revision, stdout and stderr together. Empty without file logs. */
export async function runtimeFileLines(read: FileLogs, ref: FileRef, tail: number): Promise<LogLine[]> {
  const [stdout, stderr] = await Promise.all([read(ref, "stdout", { tail }), read(ref, "stderr", { tail })]);
  return mergeByTime(stdout.items, stderr.items).slice(-tail);
}

/**
 * A stream's lines page after page, the first page read before returning so that a missing log
 * answers a problem (404) instead of an empty stream.
 */
export async function fileLines(
  read: FileLogs,
  ref: FileRef,
  stream: "build" | "stdout" | "stderr",
  tail: number | undefined
): Promise<(signal: AbortSignal) => AsyncIterable<LogLine>> {
  if (tail !== undefined) {
    const page = await read(ref, stream, { tail });
    return async function* () {
      yield* page.items;
    };
  }
  const first = await read(ref, stream, { offset: 0, limit: PAGE_LINES });
  return async function* (signal) {
    let page = first;
    for (;;) {
      yield* page.items;
      if (page.nextOffset === undefined || signal.aborted) return;
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      page = await read(ref, stream, { offset: page.nextOffset, limit: PAGE_LINES });
    }
  };
}

export interface DeploymentLogSources {
  /** The control plane's build log (worker/workspace.ts). */
  buildLogPath: string;
  /** Whether the deployment left the pipeline (its build log no longer grows). */
  finished(): Promise<boolean>;
  /** Whether it is the deployment the resource runs, or about to. */
  current(): Promise<boolean>;
  /** The agent of the resource's server and the revision's reference, asked only when needed. */
  agent(): Promise<{ agent: Pick<AgentClient, "logs" | "readDeploymentLogs">; ref: FileRef }>;
  /** Masks the deployment's frozen secrets in build lines, which were written before they were resolved. */
  redaction?: (() => Promise<(line: string) => string>) | undefined;
}

/**
 * The redaction of a deployment's build lines by its frozen secrets (M5-B, M5-D): the build runs
 * before the `secrets` step, so its log was written without them. Identity without a snapshot or
 * without the instance key.
 */
export function frozenSecretsRedaction(
  snapshots: Pick<DeploymentSecretStore, "read">,
  deploymentId: string
): () => Promise<(line: string) => string> {
  return async () => {
    const frozen = await snapshots.read(deploymentId).catch(() => null);
    if (!frozen || frozen.length === 0) return line => line;
    const redactor = createRedactor(frozen.map(secret => secret.value));
    return line => redactor.redact(line);
  };
}

/** The lines of `source`, each redacted. */
function redacted(
  source: (signal: AbortSignal) => AsyncIterable<LogLine>,
  redact: (line: string) => string
): (signal: AbortSignal) => AsyncIterable<LogLine> {
  return async function* (signal) {
    for await (const line of source(signal)) yield { ...line, line: redact(line.line) };
  };
}

/**
 * GET /deployments/:id/logs. Build: the control plane's build log, followed while the deployment
 * runs, else the agent's file log of the revision. Runtime: the live output of the current
 * deployment when followed; otherwise the revision's file logs (its last `tail` lines), the live
 * output of the current deployment standing in while the node has none yet.
 */
export async function deploymentLogSource(
  sources: DeploymentLogSources,
  query: { stream?: "build" | "runtime" | undefined; follow?: boolean | undefined; tail?: number | undefined }
): Promise<(signal: AbortSignal) => AsyncIterable<LogLine>> {
  const follow = query.follow ?? false;
  const controlPlaneBuild = (signal: AbortSignal) =>
    buildLogLines(sources.buildLogPath, { follow, finished: sources.finished, signal });
  if ((query.stream ?? "build") === "build") {
    const redact = (await sources.redaction?.()) ?? ((line: string) => line);
    // A queued or running deployment writes its build log here; an older one may only have the node's.
    if (!(await sources.finished()) || (await Bun.file(sources.buildLogPath).exists()))
      return redacted(controlPlaneBuild, redact);
    const { agent, ref } = await sources.agent();
    const read = agent.readDeploymentLogs?.bind(agent);
    return redacted(read ? await fileLines(read, ref, "build", query.tail) : controlPlaneBuild, redact);
  }
  const { agent, ref } = await sources.agent();
  const read = agent.readDeploymentLogs?.bind(agent);
  const live = (tail: number) => () => agent.logs(ref, { follow, tail });
  const current = await sources.current();
  if (current && (follow || !read)) return live(query.tail ?? LIVE_TAIL);
  if (!read) throw new AcornError("NOT_IMPLEMENTED", "The agent of this server keeps no file logs");
  let lines: LogLine[];
  try {
    lines = await runtimeFileLines(read, ref, query.tail ?? DEFAULT_RUNTIME_TAIL);
  } catch (error) {
    // Logs of the current deployment exist as soon as the node captures them: before that, live.
    if (current && error instanceof AcornError && error.code === "NOT_FOUND") return live(query.tail ?? LIVE_TAIL);
    throw error;
  }
  if (lines.length === 0 && current) return live(query.tail ?? LIVE_TAIL);
  return async function* () {
    yield* lines;
  };
}
