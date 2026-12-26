import { AcornError, type LogForwarderSettings } from "@neotamia/ntacorn-contracts";
import type { LogRetention } from "./file";
import { parseForwarderSettings } from "./forward";

// Settings of the node logs, the same variables on the agent and on the API (for the LocalAgent):
// the instance installer writes them once per node (spec M5-F, "configuration per instance").
//
// - ACORN_LOG_RETENTION_REVISIONS, ACORN_LOG_MAX_FILE_BYTES, ACORN_LOG_SEGMENTS: retention (M5-E).
// - ACORN_LOG_FORWARD_FILE: JSON file of one LogForwarderSettings or a list (M5-F). A file, since
//   OTLP headers may carry credentials.
// - ACORN_EDGE_STATS=false: no statistics of the edge's access log (M5-G).

export interface NodeLogsSettings {
  retention: Partial<LogRetention>;
  forwarders: LogForwarderSettings[];
  edgeStats: boolean;
}

function integer(source: Record<string, string | undefined>, name: string): number | undefined {
  const raw = source[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1)
    throw new AcornError("VALIDATION_ERROR", `${name} must be a positive integer`);
  return value;
}

/** Reads and validates the settings. Errors name the variable, never a value of the forwarders file. */
export async function loadNodeLogsSettings(source: Record<string, string | undefined>): Promise<NodeLogsSettings> {
  const retention: Partial<LogRetention> = {};
  const revisions = integer(source, "ACORN_LOG_RETENTION_REVISIONS");
  const maxFileBytes = integer(source, "ACORN_LOG_MAX_FILE_BYTES");
  const segments = integer(source, "ACORN_LOG_SEGMENTS");
  if (revisions !== undefined) retention.revisions = revisions;
  if (maxFileBytes !== undefined) retention.maxFileBytes = maxFileBytes;
  if (segments !== undefined) retention.segments = segments;
  let forwarders: LogForwarderSettings[] = [];
  const file = source.ACORN_LOG_FORWARD_FILE;
  if (file) {
    let text: string;
    try {
      text = await Bun.file(file).text();
    } catch {
      throw new AcornError("VALIDATION_ERROR", "ACORN_LOG_FORWARD_FILE cannot be read");
    }
    forwarders = text.trim() === "" ? [] : parseForwarderSettings(text);
  }
  return { retention, forwarders, edgeStats: source.ACORN_EDGE_STATS !== "false" };
}
