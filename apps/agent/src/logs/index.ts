import type { RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import {
  createNodeLogs,
  loadNodeLogsSettings,
  type NodeLogs,
  type NodeLogsSettings,
  type RedactorFactory,
} from "@neotamia/ntacorn-logs";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";
import type { Logger } from "../logger";

// Logs of the agent's node (lot AB, M5-E to M5-G): the file logs of the last revisions of each
// resource, written as builds and containers print them, the forwarders of the instance, and the
// statistics of the edge's JSON access log, served by GET /v1/deployments/:id/logs and
// GET /v1/edge/stats.

/**
 * Redaction of the secrets of a deployment in its build lines (M5-D), with lot AA's redactor. The
 * Docker runtime redacts the container output itself, by the secrets of each container's deployment.
 */
export const agentRedactor: RedactorFactory = values => {
  const redactor = createRedactor(values);
  return line => redactor.redact(line);
};

export type AgentLogsSettings = NodeLogsSettings;

/** ACORN_LOG_* and ACORN_EDGE_STATS (see @neotamia/ntacorn-logs `loadNodeLogsSettings`). */
export const loadAgentLogsSettings = (source: Record<string, string | undefined>): Promise<AgentLogsSettings> =>
  loadNodeLogsSettings(source);

export function createAgentLogs(input: {
  stateDir: string;
  runtime: RuntimeAdapter;
  settings?: AgentLogsSettings | undefined;
  edgeContainer: string;
  dockerSocket?: string | undefined;
  log: Logger;
  redactor?: RedactorFactory | undefined;
  runtimeRedacts?: boolean | undefined;
}): NodeLogs {
  const settings = input.settings ?? { retention: {}, forwarders: [], edgeStats: false };
  return createNodeLogs({
    stateDir: input.stateDir,
    runtime: input.runtime,
    retention: settings.retention,
    forwarders: settings.forwarders,
    redactor: input.redactor ?? agentRedactor,
    // The Docker runtime of bootstrap.ts gets lot AA's redactor: its output arrives redacted.
    runtimeRedacts: input.runtimeRedacts ?? true,
    edge: settings.edgeStats ? { container: input.edgeContainer, socketPath: input.dockerSocket } : undefined,
    log: input.log,
  });
}
