import type { RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import {
  createNodeLogs,
  loadNodeLogsSettings,
  noRedaction,
  type NodeLogs,
  type NodeLogsSettings,
  type RedactorFactory,
} from "@neotamia/ntacorn-logs";
import type { Logger } from "../logger";

// Logs of the agent's node (lot AB, M5-E to M5-G): the file logs of the last revisions of each
// resource, written as builds and containers print them, the forwarders of the instance, and the
// statistics of the edge's JSON access log, served by GET /v1/deployments/:id/logs and
// GET /v1/edge/stats.

/**
 * Redaction of the secrets of a deployment in its lines (M5-D). Lot AA's `createRedactor`
 * (@neotamia/ntacorn-secrets/redact) plugs in here:
 * `values => { const redactor = createRedactor(values); return line => redactor.redact(line); }`.
 */
export const agentRedactor: RedactorFactory = noRedaction;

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
}): NodeLogs {
  const settings = input.settings ?? { retention: {}, forwarders: [], edgeStats: false };
  return createNodeLogs({
    stateDir: input.stateDir,
    runtime: input.runtime,
    retention: settings.retention,
    forwarders: settings.forwarders,
    redactor: input.redactor ?? agentRedactor,
    edge: settings.edgeStats ? { container: input.edgeContainer, socketPath: input.dockerSocket } : undefined,
    log: input.log,
  });
}
