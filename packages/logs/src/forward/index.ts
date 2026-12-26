import {
  LOG_FORWARD_DEFAULTS,
  type ForwardedLogLine,
  type LogForwarder,
  type LogForwarderSettings,
} from "@neotamia/ntacorn-contracts";
import { notImplemented } from "../support";

// Log forwarding (M5-F): Loki's push API (`POST <url>/loki/api/v1/push`, JSON streams labelled with
// the project, environment, resource and revision) and OTLP/HTTP logs (`POST <url>/v1/logs`, JSON).
// No protobuf, no dependency. The batcher pushes every second or 500 lines, within a bounded buffer
// that drops the oldest lines when the backend stays down.

export interface ForwarderOptions {
  /** Default the global fetch; the fakes of test-utils/services in tests. */
  fetch?: typeof fetch | undefined;
}

/** Stub until lot AB. */
export function createLokiForwarder(
  _settings: Extract<LogForwarderSettings, { kind: "loki" }>,
  _options: ForwarderOptions = {}
): LogForwarder {
  return { kind: "loki", push: async () => notImplemented("The Loki forwarder") };
}

/** Stub until lot AB. */
export function createOtlpForwarder(
  _settings: Extract<LogForwarderSettings, { kind: "otlp" }>,
  _options: ForwarderOptions = {}
): LogForwarder {
  return { kind: "otlp", push: async () => notImplemented("The OTLP forwarder") };
}

export interface BatchingForwarder {
  /** Buffers the line; never blocks the log stream. */
  write(line: ForwardedLogLine): void;
  /** Pushes what is buffered (shutdown, tests). */
  flush(): Promise<void>;
  /** Lines dropped because the buffer was full. */
  readonly dropped: number;
  close(): Promise<void>;
}

/** Stub until lot AB. */
export function createBatchingForwarder(
  _forwarder: LogForwarder,
  _options: Partial<typeof LOG_FORWARD_DEFAULTS> = {}
): BatchingForwarder {
  return notImplemented("The batching forwarder");
}
