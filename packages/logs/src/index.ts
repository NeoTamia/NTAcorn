// Public API of @neotamia/ntacorn-logs (lot AB, spec M5 3.2): the file log store of the agent
// (M5-E), the collector of build and runtime output, the Loki and OTLP forwarders (M5-F), the edge
// access log statistics (M5-G), and `createNodeLogs`, which puts them together for a node.
export {
  ACCESS_LOG_RETENTION_MS,
  createAccessLogAggregator,
  followContainerOutput,
  followEdgeAccessLog,
  hostOf,
  type AccessLogAggregator,
  type AccessLogAggregatorOptions,
} from "./access";
export {
  DEFAULT_LOG_PAGE_LINES,
  captureRuntimeLogs,
  createLogCollector,
  type AttachOptions,
  type LogCollector,
  type LogCollectorOptions,
} from "./collect";
export { loadNodeLogsSettings, type NodeLogsSettings } from "./config";
export {
  LOG_LINE_MAX_LENGTH,
  createFileLogStore,
  logFileTarget,
  type FileLogStore,
  type FileLogStoreOptions,
  type LogFileTarget,
  type LogRetention,
} from "./file";
export {
  createBatchingForwarder,
  createLogForwarder,
  createLokiForwarder,
  createOtlpForwarder,
  parseForwarderSettings,
  type BatchingForwarder,
  type BatchingOptions,
  type ForwarderOptions,
} from "./forward";
export { createNodeLogs, type NodeLogs, type NodeLogsOptions } from "./node";
export {
  compareTimestamps,
  noRedaction,
  type LogsLogFields,
  type LogsLogger,
  type RedactLine,
  type RedactorFactory,
} from "./support";
