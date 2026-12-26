import {
  AcornError,
  LOG_FORWARD_DEFAULTS,
  LogForwarderSettingsSchema,
  parseWith,
  type ForwardedLogLine,
  type LogForwarder,
  type LogForwarderKind,
  type LogForwarderSettings,
} from "@neotamia/ntacorn-contracts";

// Log forwarding (M5-F): Loki's push API (`POST <url>/loki/api/v1/push`, JSON streams labelled with
// the project, environment, resource and revision) and OTLP/HTTP logs (`POST <url>/v1/logs`, JSON).
// No protobuf, no dependency. The batcher pushes every second or 500 lines, within a bounded buffer
// that drops the oldest lines when the backend stays down.

export interface ForwarderOptions {
  /** Default the global fetch; the fakes of test-utils/services in tests. */
  fetch?: typeof fetch | undefined;
  /** Timeout of one push. Default 10 s. */
  timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;
// Loki label names (Prometheus data model).
const LABEL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const base = (url: string) => url.replace(/\/+$/, "");
/** Nanoseconds since the epoch, as the decimal string both APIs take. */
const nanos = (at: string) => `${BigInt(Date.parse(at)) * 1_000_000n}`;

async function post(
  kind: LogForwarderKind,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: ForwarderOptions
): Promise<void> {
  const fetcher = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    throw new AcornError("RUNTIME_UNAVAILABLE", `The ${kind} backend is unreachable`);
  }
  // The body may hold an error message of the backend: drained, never repeated.
  await response.arrayBuffer().catch(() => undefined);
  if (!response.ok)
    throw new AcornError("RUNTIME_UNAVAILABLE", `The ${kind} backend refused the batch (HTTP ${response.status})`, {
      status: response.status,
    });
}

/** Loki labels of a line: what it belongs to, never its content. */
function lokiLabels(line: ForwardedLogLine, extra: Record<string, string>): Record<string, string> {
  return {
    ...extra,
    source: "ntacorn",
    project_id: line.target.projectId,
    environment_id: line.target.environmentId,
    resource_id: line.target.resourceId,
    revision: String(line.target.revision),
    stream: line.stream,
    ...(line.service === undefined ? {} : { service: line.service }),
  };
}

export function createLokiForwarder(
  settings: Extract<LogForwarderSettings, { kind: "loki" }>,
  options: ForwarderOptions = {}
): LogForwarder {
  const extra = settings.labels ?? {};
  for (const name of Object.keys(extra))
    if (!LABEL_NAME.test(name)) throw new AcornError("VALIDATION_ERROR", `Invalid Loki label name ${name}`);
  const url = `${base(settings.url)}/loki/api/v1/push`;
  const headers: Record<string, string> = settings.tenantId ? { "x-scope-orgid": settings.tenantId } : {};
  return {
    kind: "loki",
    async push(batch) {
      if (batch.length === 0) return;
      const streams = new Map<string, { stream: Record<string, string>; values: [string, string][] }>();
      for (const line of batch) {
        const labels = lokiLabels(line, extra);
        const key = JSON.stringify(Object.entries(labels).toSorted(([a], [b]) => (a < b ? -1 : 1)));
        const entry = streams.get(key) ?? { stream: labels, values: [] };
        entry.values.push([nanos(line.at), line.line]);
        streams.set(key, entry);
      }
      // Within a stream, Loki wants entries in time order.
      for (const entry of streams.values())
        entry.values.sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
      await post("loki", url, headers, { streams: [...streams.values()] }, options);
    },
  };
}

type OtlpValue = { stringValue: string } | { intValue: string };
const attribute = (key: string, value: OtlpValue) => ({ key, value });

export function createOtlpForwarder(
  settings: Extract<LogForwarderSettings, { kind: "otlp" }>,
  options: ForwarderOptions = {}
): LogForwarder {
  const url = `${base(settings.url)}/v1/logs`;
  const headers = settings.headers ?? {};
  return {
    kind: "otlp",
    async push(batch) {
      if (batch.length === 0) return;
      const observed = `${BigInt(Date.now()) * 1_000_000n}`;
      // One resource per deployment: the attributes OpenTelemetry puts on the emitting entity.
      const resources = new Map<string, { target: ForwardedLogLine["target"]; records: unknown[] }>();
      for (const line of batch) {
        const entry = resources.get(line.target.deploymentId) ?? { target: line.target, records: [] };
        entry.records.push({
          timeUnixNano: nanos(line.at),
          observedTimeUnixNano: observed,
          body: { stringValue: line.line },
          attributes: [
            attribute("log.iostream", { stringValue: line.stream }),
            ...(line.service === undefined ? [] : [attribute("ntacorn.service", { stringValue: line.service })]),
          ],
        });
        resources.set(line.target.deploymentId, entry);
      }
      const resourceLogs = [...resources.values()].map(({ target, records }) => ({
        resource: {
          attributes: [
            attribute("service.name", { stringValue: `ntacorn-${target.resourceId}` }),
            attribute("ntacorn.project.id", { stringValue: target.projectId }),
            attribute("ntacorn.environment.id", { stringValue: target.environmentId }),
            attribute("ntacorn.resource.id", { stringValue: target.resourceId }),
            attribute("ntacorn.deployment.id", { stringValue: target.deploymentId }),
            attribute("ntacorn.revision", { intValue: String(target.revision) }),
          ],
        },
        scopeLogs: [{ scope: { name: "ntacorn" }, logRecords: records }],
      }));
      await post("otlp", url, headers, { resourceLogs }, options);
    },
  };
}

/** The forwarder of one setting. */
export function createLogForwarder(settings: LogForwarderSettings, options: ForwarderOptions = {}): LogForwarder {
  return settings.kind === "loki" ? createLokiForwarder(settings, options) : createOtlpForwarder(settings, options);
}

const MAX_FORWARDERS = 8;

/**
 * The forwarders of an instance, from the JSON of ACORN_LOG_FORWARD_FILE: one setting or a list.
 * Errors name the field, never a value (the file may hold credentials in headers).
 */
export function parseForwarderSettings(text: string): LogForwarderSettings[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AcornError("VALIDATION_ERROR", "The log forwarders file is not valid JSON");
  }
  const items: unknown[] = Array.isArray(value) ? value : [value];
  if (items.length > MAX_FORWARDERS)
    throw new AcornError("VALIDATION_ERROR", `The log forwarders file holds more than ${MAX_FORWARDERS} entries`);
  return items.map((item, index) => {
    const parsed = parseWith(LogForwarderSettingsSchema, undefined, item);
    if (!parsed.ok) throw new AcornError("VALIDATION_ERROR", `The log forwarder ${index + 1} of the file is invalid`);
    return parsed.value;
  });
}

export interface BatchingOptions {
  /** Pushes at least this often while lines wait. Default 1 s. */
  intervalMs?: number | undefined;
  /** Lines per push; a full batch is pushed at once. Default 500. */
  maxLines?: number | undefined;
  /** Lines kept while the backend is down; the oldest go first. Default 10 000. */
  bufferLines?: number | undefined;
  /** A push failed: the lines stay buffered for the next attempt. */
  onError?: ((error: unknown, forwarder: LogForwarderKind) => void) | undefined;
}

export interface BatchingForwarder {
  readonly kind: LogForwarderKind;
  /** Buffers the line; never blocks the log stream. */
  write(line: ForwardedLogLine): void;
  /** Pushes what is buffered, until the buffer is empty or a push fails (shutdown, tests). */
  flush(): Promise<void>;
  /** Lines dropped because the buffer was full. */
  readonly dropped: number;
  /** Lines waiting for a push. */
  readonly buffered: number;
  close(): Promise<void>;
}

export function createBatchingForwarder(forwarder: LogForwarder, options: BatchingOptions = {}): BatchingForwarder {
  const intervalMs = options.intervalMs ?? LOG_FORWARD_DEFAULTS.intervalMs;
  const maxLines = options.maxLines ?? LOG_FORWARD_DEFAULTS.maxLines;
  const bufferLines = Math.max(options.bufferLines ?? LOG_FORWARD_DEFAULTS.bufferLines, maxLines);
  let buffer: ForwardedLogLine[] = [];
  let dropped = 0;
  let closed = false;
  let pushing: Promise<void> | undefined;
  let soon: ReturnType<typeof setTimeout> | undefined;

  /** Keeps the newest `bufferLines` lines. */
  function bound(): void {
    const excess = buffer.length - bufferLines;
    if (excess <= 0) return;
    buffer = buffer.slice(excess);
    dropped += excess;
  }

  /** Pushes batch after batch; `full` stops at the last incomplete one, which waits for the tick. */
  async function drain(full: boolean): Promise<void> {
    while (buffer.length >= (full ? maxLines : 1)) {
      const batch = buffer.slice(0, maxLines);
      buffer = buffer.slice(batch.length);
      try {
        // oxlint-disable-next-line no-await-in-loop -- one push at a time keeps the lines in order
        await forwarder.push(batch);
      } catch (error) {
        // Back in front, for the next tick: lines written meanwhile stay after them.
        buffer = [...batch, ...buffer];
        bound();
        options.onError?.(error, forwarder.kind);
        return;
      }
    }
  }

  function flush(full = false): Promise<void> {
    pushing ??= drain(full).finally(() => {
      pushing = undefined;
    });
    return pushing;
  }

  const timer = setInterval(() => void flush(), intervalMs);
  timer.unref?.();

  return {
    kind: forwarder.kind,
    write(line) {
      if (closed) return;
      buffer.push(line);
      bound();
      // A full batch goes at once, without waiting for the tick (unless a push is running).
      if (buffer.length >= maxLines && !pushing && !soon)
        soon = setTimeout(() => {
          soon = undefined;
          void flush(true);
        }, 0);
    },
    async flush() {
      await pushing;
      await flush();
    },
    get dropped() {
      return dropped;
    },
    get buffered() {
      return buffer.length;
    },
    async close() {
      closed = true;
      clearInterval(timer);
      clearTimeout(soon);
      await pushing;
      await flush();
    },
  };
}
