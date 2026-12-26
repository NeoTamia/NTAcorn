import type {
  AgentDeploymentLogsQuery,
  DeploymentLogPage,
  EdgeStatsMinute,
  LogForwarderSettings,
  LogSink,
  RuntimeAdapter,
} from "@neotamia/ntacorn-contracts";
import { createAccessLogAggregator, followEdgeAccessLog, type AccessLogAggregator } from "./access";
import { captureRuntimeLogs, createLogCollector, type LogCollector } from "./collect";
import { createFileLogStore, type FileLogStore, type LogFileTarget, type LogRetention } from "./file";
import {
  createBatchingForwarder,
  createLogForwarder,
  type BatchingForwarder,
  type BatchingOptions,
  type ForwarderOptions,
} from "./forward";
import { errorFields, type LogsLogger, type RedactorFactory } from "./support";

// What a node runs for its logs (M5-E to M5-G), the same on a remote agent and on the API for the
// LocalAgent of the `local` server: the file store, the collector behind the runtime, the
// forwarders of the instance, and the statistics of the edge's access log.

export interface NodeLogsOptions {
  /** ACORN_AGENT_STATE_DIR on an agent, ACORN_STATE_DIR on the API. */
  stateDir: string;
  /** The node's runtime: wrapped so that what it deploys is captured. */
  runtime: RuntimeAdapter;
  retention?: Partial<LogRetention> | undefined;
  /** Forwarders of the runtime lines (ACORN_LOG_FORWARD_FILE). */
  forwarders?: readonly LogForwarderSettings[] | undefined;
  /** Lot AA's redactor (`createRedactor`), for the lines the runtime does not redact. Default none. */
  redactor?: RedactorFactory | undefined;
  /** The runtime redacts its own output (the Docker runtime given lot AA's redactor). */
  runtimeRedacts?: boolean | undefined;
  /** The edge whose stdout holds the JSON access log. Absent: no statistics. */
  edge?: { container: string; socketPath?: string | undefined } | undefined;
  log?: LogsLogger | undefined;
  /** Tests: fetch of the forwarders, batching, capture retry. */
  forwarding?: (ForwarderOptions & BatchingOptions) | undefined;
  retryMs?: number | undefined;
}

export interface NodeLogs {
  readonly store: FileLogStore;
  readonly collector: LogCollector;
  readonly forwarders: readonly BatchingForwarder[];
  readonly aggregator: AccessLogAggregator | undefined;
  /** The runtime given, capturing what it applies. */
  readonly runtime: RuntimeAdapter;
  /** Sink of a build's output on this node. */
  buildSink(target: LogFileTarget): LogSink;
  deploymentLogs(deploymentId: string, query: AgentDeploymentLogsQuery): Promise<DeploymentLogPage>;
  /** Complete minutes of the edge from `since`; empty without an edge. */
  edgeStats(since?: string | undefined): Promise<EdgeStatsMinute[]>;
  close(): Promise<void>;
}

export function createNodeLogs(options: NodeLogsOptions): NodeLogs {
  const log = options.log ?? (() => undefined);
  const store = createFileLogStore({ stateDir: options.stateDir, retention: options.retention });
  const forwarders = (options.forwarders ?? []).map(settings =>
    createBatchingForwarder(createLogForwarder(settings, options.forwarding), {
      ...options.forwarding,
      onError: (error, kind) => log("warn", "logs.forward_failed", { kind, ...errorFields(error) }),
    })
  );
  const collector = createLogCollector({
    store,
    runtime: options.runtime,
    forwarders,
    redactor: options.redactor,
    runtimeRedacts: options.runtimeRedacts,
    retryMs: options.retryMs,
    log,
  });
  const stopping = new AbortController();
  const aggregator = options.edge ? createAccessLogAggregator() : undefined;
  const following =
    options.edge && aggregator
      ? followEdgeAccessLog({
          aggregator,
          container: options.edge.container,
          socketPath: options.edge.socketPath,
          signal: stopping.signal,
          log,
        })
      : Promise.resolve();

  return {
    store,
    collector,
    forwarders,
    aggregator,
    runtime: captureRuntimeLogs(options.runtime, collector, log),
    buildSink: target => collector.buildSink(target),
    deploymentLogs: (deploymentId, query) => collector.page(deploymentId, query),
    edgeStats: async since => aggregator?.minutes(since) ?? [],
    async close() {
      stopping.abort();
      await collector.close();
      await Promise.all(forwarders.map(forwarder => forwarder.close()));
      await following;
    },
  };
}
