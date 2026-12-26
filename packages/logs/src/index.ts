// Public API of @neotamia/ntacorn-logs (lot AB, spec M5 3.2): the file log store of the agent
// (M5-E), the Loki and OTLP forwarders (M5-F), the edge access log statistics (M5-G), one subfolder
// each. Typed stubs until lot AB.
export { createAccessLogAggregator, type AccessLogAggregator } from "./access";
export { createFileLogStore, type FileLogStoreOptions } from "./file";
export {
  createBatchingForwarder,
  createLokiForwarder,
  createOtlpForwarder,
  type BatchingForwarder,
  type ForwarderOptions,
} from "./forward";
