import type { LogLine } from "@neotamia/ntacorn-contracts";

export type LogStream = "build" | "runtime";

/** A rendered log line. `stream` is the LogLine stream when the API sent one. */
export interface LogEntry {
  at?: Date | undefined;
  stream?: LogLine["stream"] | undefined;
  service?: string | undefined;
  line: string;
}

const STREAMS = new Set(["stdout", "stderr", "build"]);

/**
 * Normalises one server-sent event of GET /deployments/:id/logs. The contracts type log lines as
 * LogLine but leave the event framing to lot F, so a JSON LogLine, a JSON string and plain text are
 * all accepted. Eden already parses JSON payloads; strings that hold JSON are parsed here.
 */
export function toLogEntries(payload: unknown): LogEntry[] {
  if (payload === null || payload === undefined) return [];
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return toLogEntries(JSON.parse(trimmed));
      } catch {
        // Plain text that only looks like JSON.
      }
    }
    return payload.split(/\r?\n/).map(line => ({ line }));
  }
  if (Array.isArray(payload)) return payload.flatMap(toLogEntries);
  if (typeof payload === "object") {
    const value = payload as Record<string, unknown>;
    // Eden wraps server-sent events as { event, data, id }.
    if ("data" in value && !("line" in value)) return toLogEntries(value.data);
    if (typeof value.line === "string") {
      const at = typeof value.at === "string" || value.at instanceof Date ? new Date(value.at) : undefined;
      return [
        {
          line: value.line,
          at: at && !Number.isNaN(at.getTime()) ? at : undefined,
          stream:
            typeof value.stream === "string" && STREAMS.has(value.stream)
              ? (value.stream as LogLine["stream"])
              : undefined,
          service: typeof value.service === "string" ? value.service : undefined,
        },
      ];
    }
  }
  return [{ line: String(JSON.stringify(payload)) }];
}
