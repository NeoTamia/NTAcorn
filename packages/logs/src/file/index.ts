import { appendFile, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AcornError,
  LOG_RETENTION_DEFAULTS,
  LOG_STREAMS,
  type LogLine,
  type LogRange,
  type LogStore,
  type LogStream,
  type LogTarget,
} from "@neotamia/ntacorn-contracts";
import { readLines, readTail } from "./lines";

// File logs on the node (M5-E): `<stateDir>/logs/<resourceId>/<deploymentId>/<stream>.log`
// (deploymentLogPath), one JSON LogLine per line, rotated at `maxFileBytes` with `segments` kept
// (`<stream>.log`, then `<stream>.log.1` and so on, the oldest dropped), and the last `revisions`
// deployments of each resource kept by `prune`. The agent writes them (the LocalAgent in the API
// for the local server); the API reads them through GET /v1/deployments/:deploymentId/logs.
//
// Each deployment directory holds a `meta.json` written on its first line: its target and when it
// started, which orders the deployments of a resource for `prune` whatever their ids.

/** Retention of the file logs, every field a number (LOG_RETENTION_DEFAULTS holds the defaults). */
export interface LogRetention {
  /** Deployments kept per resource. */
  revisions: number;
  /** Size at which a log file is rotated. */
  maxFileBytes: number;
  /** Files kept per stream, the current one included. */
  segments: number;
}

export interface FileLogStoreOptions {
  /** ACORN_STATE_DIR of the agent (or of the API for the LocalAgent). */
  stateDir: string;
  retention?: Partial<LogRetention> | undefined;
  /** Clock of `meta.json` (tests). */
  now?: (() => number) | undefined;
}

/**
 * What a log file is written for. Build lines are written before the revision is known (the agent
 * only gets it with the deploy), so only the resource and the deployment are required here; the
 * forwarders get full LogTargets.
 */
export type LogFileTarget = Pick<LogTarget, "resourceId" | "deploymentId"> & Partial<LogTarget>;

export interface FileLogStore extends LogStore {
  readonly retention: Readonly<LogRetention>;
  append(target: LogFileTarget, lines: LogLine[]): Promise<void>;
  /**
   * Lines of one stream, oldest first. `offset` counts the lines of the segments still kept.
   * `options.resourceId` saves the lookup of the deployment's directory.
   */
  read(
    deploymentId: string,
    stream: LogStream,
    range: LogRange,
    options?: { resourceId?: string | undefined }
  ): AsyncIterable<LogLine>;
  /** Creates the deployment's directory and `meta.json` without a line, so that `prune` counts it. */
  ensure(target: LogFileTarget): Promise<void>;
  /** `at` of the last line of the deployment, all streams, or undefined without any. */
  lastLineAt(deploymentId: string, options?: { resourceId?: string | undefined }): Promise<string | undefined>;
  /** Deployments with logs, most recent first. */
  deployments(resourceId: string): Promise<string[]>;
  /** Resolves once every write started so far reached the disk. */
  idle(): Promise<void>;
}

/**
 * Only the fields of a LogFileTarget: callers pass whole build requests, whose other fields (a
 * clone credential, paths) must never reach `meta.json`.
 */
export function logFileTarget(input: LogFileTarget): LogFileTarget {
  return {
    resourceId: input.resourceId,
    deploymentId: input.deploymentId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
    ...(input.revision === undefined ? {} : { revision: input.revision }),
  };
}

interface Meta {
  target: LogFileTarget;
  createdAt: number;
}

/** A line longer than this is cut: one runaway line must not fill a segment by itself. */
export const LOG_LINE_MAX_LENGTH = 16_384;
const META = "meta.json";
// Ids become path segments: anything else than a plain id is refused before touching the disk.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const fileOf = (dir: string, stream: LogStream) => join(dir, `${stream}.log`);
/** `<stream>.log` is segment 0, the older ones `<stream>.log.<n>`. */
const segmentPath = (file: string, index: number) => (index === 0 ? file : `${file}.${index}`);

function segment(value: string, what: string): string {
  if (!SAFE_SEGMENT.test(value)) throw new AcornError("VALIDATION_ERROR", `Invalid ${what} for a log path`);
  return value;
}

function positive(value: number | undefined, fallback: number, what: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new AcornError("VALIDATION_ERROR", `${what} must be at least 1`);
  return value;
}

export function createFileLogStore(options: FileLogStoreOptions): FileLogStore {
  const now = options.now ?? Date.now;
  const retention: LogRetention = {
    revisions: positive(options.retention?.revisions, LOG_RETENTION_DEFAULTS.revisions, "revisions"),
    maxFileBytes: positive(options.retention?.maxFileBytes, LOG_RETENTION_DEFAULTS.maxFileBytes, "maxFileBytes"),
    segments: positive(options.retention?.segments, LOG_RETENTION_DEFAULTS.segments, "segments"),
  };
  const root = join(options.stateDir, "logs");
  /** Writes of each file, one after the other. */
  const queues = new Map<string, Promise<void>>();
  /** Size of each current file, read once from the disk. */
  const sizes = new Map<string, number>();
  /** Resource of each deployment seen, for reads and meta. */
  const resources = new Map<string, string>();
  const metas = new Map<string, Promise<void>>();
  /** Pruned deployments: a late line of a capture that is stopping must not recreate them. */
  const pruned = new Set<string>();

  /** The directory of deploymentLogPath. */
  const directory = (resourceId: string, deploymentId: string) =>
    join(root, segment(resourceId, "resource id"), segment(deploymentId, "deployment id"));

  function enqueue(key: string, work: () => Promise<void>): Promise<void> {
    const next = (queues.get(key) ?? Promise.resolve()).then(work);
    const settled = next.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return next;
  }

  async function writeMeta(target: LogFileTarget): Promise<void> {
    const dir = directory(target.resourceId, target.deploymentId);
    const path = join(dir, META);
    await mkdir(dir, { recursive: true });
    const current = await readMeta(path);
    const merged: Meta = {
      target: logFileTarget({ ...current?.target, ...logFileTarget(target) }),
      createdAt: current?.createdAt ?? now(),
    };
    if (current && JSON.stringify(current) === JSON.stringify(merged)) return;
    await writeFile(path, `${JSON.stringify(merged)}\n`);
  }

  /** meta.json once per deployment, again when the target gains fields (the revision). */
  function ensureMeta(input: LogFileTarget): Promise<void> {
    const target = logFileTarget(input);
    resources.set(target.deploymentId, target.resourceId);
    const key = `${target.deploymentId}:${target.revision ?? ""}`;
    let pending = metas.get(key);
    if (!pending) {
      pending = enqueue(join(directory(target.resourceId, target.deploymentId), META), () => writeMeta(target));
      metas.set(key, pending);
      pending.catch(() => metas.delete(key));
    }
    return pending;
  }

  async function sizeOf(file: string): Promise<number> {
    const known = sizes.get(file);
    if (known !== undefined) return known;
    const size = await stat(file).then(
      info => info.size,
      () => 0
    );
    sizes.set(file, size);
    return size;
  }

  async function rotate(file: string): Promise<void> {
    const last = retention.segments - 1;
    await rm(segmentPath(file, Math.max(last, 0)), { force: true });
    for (let index = last - 1; index >= 0; index -= 1)
      // oxlint-disable-next-line no-await-in-loop -- each rename frees the name of the next one
      await rename(segmentPath(file, index), segmentPath(file, index + 1)).catch(error => {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      });
    sizes.set(file, 0);
  }

  async function writeLines(file: string, text: string): Promise<void> {
    const bytes = Buffer.byteLength(text);
    const size = await sizeOf(file);
    if (size > 0 && size + bytes > retention.maxFileBytes) await rotate(file);
    await appendFile(file, text);
    sizes.set(file, (sizes.get(file) ?? 0) + bytes);
  }

  async function locate(deploymentId: string, resourceId: string | undefined): Promise<string> {
    segment(deploymentId, "deployment id");
    const candidates = [resourceId, resources.get(deploymentId)].filter((value): value is string => !!value);
    for (const candidate of candidates)
      // oxlint-disable-next-line no-await-in-loop -- at most two candidates, the first usually wins
      if (await exists(directory(candidate, deploymentId))) return directory(candidate, deploymentId);
    const owners = await readdir(root).catch(() => [] as string[]);
    for (const owner of owners)
      // oxlint-disable-next-line no-await-in-loop -- a scan only when the resource is unknown
      if (SAFE_SEGMENT.test(owner) && (await exists(directory(owner, deploymentId)))) {
        resources.set(deploymentId, owner);
        return directory(owner, deploymentId);
      }
    throw new AcornError("NOT_FOUND", "No logs are kept for this deployment (never written or pruned)");
  }

  /** Files of one stream, oldest segment first. */
  async function filesOf(dir: string, stream: LogStream): Promise<string[]> {
    const file = fileOf(dir, stream);
    const files: string[] = [];
    for (let index = retention.segments - 1; index >= 0; index -= 1)
      // oxlint-disable-next-line no-await-in-loop -- a handful of segments
      if (await exists(segmentPath(file, index))) files.push(segmentPath(file, index));
    return files;
  }

  async function pendingOf(dir: string): Promise<void> {
    const prefix = `${dir}/`;
    await Promise.all([...queues.entries()].filter(([key]) => key.startsWith(prefix)).map(([, queue]) => queue));
  }

  const store: FileLogStore = {
    retention,

    async append(target, lines) {
      if (lines.length === 0 || pruned.has(target.deploymentId)) return;
      const dir = directory(target.resourceId, target.deploymentId);
      await ensureMeta(target);
      const byStream = new Map<LogStream, string[]>();
      for (const line of lines) {
        const entry: LogLine = {
          at: line.at,
          stream: line.stream,
          ...(line.service === undefined ? {} : { service: line.service }),
          line: line.line.length > LOG_LINE_MAX_LENGTH ? line.line.slice(0, LOG_LINE_MAX_LENGTH) : line.line,
        };
        byStream.set(line.stream, [...(byStream.get(line.stream) ?? []), `${JSON.stringify(entry)}\n`]);
      }
      await Promise.all(
        [...byStream].map(([stream, entries]) => {
          const file = fileOf(dir, stream);
          return enqueue(file, () =>
            pruned.has(target.deploymentId) ? Promise.resolve() : writeLines(file, entries.join(""))
          );
        })
      );
    },

    async *read(deploymentId, stream, range, readOptions = {}) {
      const dir = await locate(deploymentId, readOptions.resourceId);
      await pendingOf(dir);
      const files = await filesOf(dir, stream);
      if (range.tail !== undefined) {
        yield* await readTail(files, range.tail);
        return;
      }
      yield* readLines(files, range.offset ?? 0, range.limit);
    },

    async ensure(target) {
      if (pruned.has(target.deploymentId)) return;
      await ensureMeta(target);
    },

    async lastLineAt(deploymentId, lookup = {}) {
      let dir: string;
      try {
        dir = await locate(deploymentId, lookup.resourceId);
      } catch {
        return undefined;
      }
      await pendingOf(dir);
      let last: string | undefined;
      for (const stream of LOG_STREAMS) {
        // oxlint-disable-next-line no-await-in-loop -- three streams
        const [line] = await readTail(await filesOf(dir, stream), 1);
        if (line && (last === undefined || line.at > last)) last = line.at;
      }
      return last;
    },

    async deployments(resourceId) {
      const dir = join(root, segment(resourceId, "resource id"));
      const names = (await readdir(dir).catch(() => [] as string[])).filter(name => SAFE_SEGMENT.test(name));
      const dated = await Promise.all(
        names.map(async name => {
          const meta = await readMeta(join(dir, name, META));
          const createdAt =
            meta?.createdAt ??
            (await stat(join(dir, name)).then(
              info => info.mtimeMs,
              () => 0
            ));
          return { name, createdAt };
        })
      );
      // Ids are UUIDv7: on equal dates, the larger one is the later deployment.
      return dated
        .toSorted((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
        .map(entry => entry.name);
    },

    async prune(resourceId, keep) {
      const removed = (await store.deployments(resourceId)).slice(Math.max(keep, 0));
      for (const deploymentId of removed) {
        pruned.add(deploymentId);
        const dir = directory(resourceId, deploymentId);
        // oxlint-disable-next-line no-await-in-loop -- one deployment after the other, each write first
        await pendingOf(dir);
        // oxlint-disable-next-line no-await-in-loop -- see above
        await rm(dir, { recursive: true, force: true });
        for (const key of sizes.keys()) if (key.startsWith(`${dir}/`)) sizes.delete(key);
        for (const key of metas.keys()) if (key.startsWith(`${deploymentId}:`)) metas.delete(key);
        resources.delete(deploymentId);
      }
      return removed;
    },

    async idle() {
      while (queues.size > 0) await Promise.all(queues.values());
    },
  };
  return store;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  );
}

async function readMeta(path: string): Promise<Meta | undefined> {
  try {
    const value: unknown = JSON.parse(await Bun.file(path).text());
    if (typeof value !== "object" || value === null) return undefined;
    const { target, createdAt } = value as Partial<Meta>;
    return typeof createdAt === "number" && typeof target === "object" && target !== null
      ? { target, createdAt }
      : undefined;
  } catch {
    return undefined;
  }
}
