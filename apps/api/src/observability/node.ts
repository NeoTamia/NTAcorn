import type { RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import {
  createNodeLogs,
  loadNodeLogsSettings,
  noRedaction,
  type NodeLogs,
  type NodeLogsSettings,
  type RedactorFactory,
} from "@neotamia/ntacorn-logs";
import type { LocalAgentLogs } from "../agent/local";
import type { Logger } from "../logger";

// Logs of the control plane's host for the LocalAgent of the `local` server (lot AB, M5-E to
// M5-G): the same node logs as a remote agent's, in ACORN_STATE_DIR/logs, with the same settings
// (ACORN_LOG_*, ACORN_EDGE_STATS) and the statistics of the local acorn-caddy.

/**
 * Redaction of the secrets of a deployment in its lines (M5-D). Lot AA's `createRedactor`
 * (@neotamia/ntacorn-secrets/redact) plugs in here:
 * `values => { const redactor = createRedactor(values); return line => redactor.redact(line); }`.
 */
export const apiRedactor: RedactorFactory = noRedaction;

export type ObservabilitySettings = NodeLogsSettings;

/** Read at start (index.ts). Errors name the variable, never a value. */
export const loadObservabilitySettings = (source: Record<string, string | undefined>): Promise<ObservabilitySettings> =>
  loadNodeLogsSettings(source);

export function createLocalNodeLogs(input: {
  stateDir: string;
  runtime: RuntimeAdapter;
  edgeContainer: string;
  dockerSocket?: string | undefined;
  settings?: ObservabilitySettings | undefined;
  log?: Logger | undefined;
  redactor?: RedactorFactory | undefined;
}): NodeLogs {
  const settings = input.settings ?? { retention: {}, forwarders: [], edgeStats: false };
  return createNodeLogs({
    stateDir: input.stateDir,
    runtime: input.runtime,
    retention: settings.retention,
    forwarders: settings.forwarders,
    redactor: input.redactor ?? apiRedactor,
    edge: settings.edgeStats ? { container: input.edgeContainer, socketPath: input.dockerSocket } : undefined,
    log: input.log,
  });
}

/** The LocalAgent's view of the node logs. */
export function localAgentLogs(logs: NodeLogs): LocalAgentLogs {
  return {
    buildSink: target => logs.buildSink(target),
    readDeploymentLogs: (ref, stream, range) =>
      logs.deploymentLogs(ref.deploymentId, { resourceId: ref.resourceId, stream, ...range }),
    edgeStats: since => logs.edgeStats(since),
  };
}
