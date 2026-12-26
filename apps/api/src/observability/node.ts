import type { RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import {
  createNodeLogs,
  loadNodeLogsSettings,
  type NodeLogs,
  type NodeLogsSettings,
  type RedactorFactory,
} from "@neotamia/ntacorn-logs";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";
import type { LocalAgentLogs } from "../agent/local";
import type { Logger } from "../logger";

// Logs of the control plane's host for the LocalAgent of the `local` server (lot AB, M5-E to
// M5-G): the same node logs as a remote agent's, in ACORN_STATE_DIR/logs, with the same settings
// (ACORN_LOG_*, ACORN_EDGE_STATS) and the statistics of the local acorn-caddy.

/** Redaction of a deployment's secret values (M5-D), with lot AA's redactor. */
export const apiRedactor: RedactorFactory = values => {
  const redactor = createRedactor(values);
  return line => redactor.redact(line);
};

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
    // The local Docker runtime gets lot AA's redactor (bootstrap.ts): its output arrives redacted.
    runtimeRedacts: true,
    edge: settings.edgeStats ? { container: input.edgeContainer, socketPath: input.dockerSocket } : undefined,
    log: input.log,
  });
}

/** The LocalAgent's view of the node logs. */
export function localAgentLogs(logs: NodeLogs): LocalAgentLogs {
  return {
    readDeploymentLogs: (ref, stream, range) =>
      logs.deploymentLogs(ref.deploymentId, { resourceId: ref.resourceId, stream, ...range }),
    edgeStats: since => logs.edgeStats(since),
  };
}
