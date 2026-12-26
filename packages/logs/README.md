# @neotamia/ntacorn-logs

Logs and observability of a node (lot AB, spec M5-E to M5-G), used by the agent and by the API for
the LocalAgent of the `local` server.

| Entry       | Exports                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------- |
| `./file`    | `createFileLogStore`: `<state>/logs/<resourceId>/<deploymentId>/{build,stdout,stderr}.log`        |
| `./collect` | `createLogCollector`, `captureRuntimeLogs`: build and runtime output, redacted, attached          |
| `./forward` | `createLokiForwarder`, `createOtlpForwarder`, `createBatchingForwarder`, `parseForwarderSettings` |
| `./access`  | `createAccessLogAggregator`, `followEdgeAccessLog`: per host and minute from the edge's stdout    |
| `.`         | All of the above, `createNodeLogs` (what a node runs) and `loadNodeLogsSettings`                  |

- Files hold one JSON `LogLine` per line, rotated at `maxFileBytes` (50 MiB) with `segments` (3)
  kept; `prune` keeps the `revisions` (10) most recent deployments of a resource, ordered by the
  `createdAt` of their `meta.json`.
- Lines are redacted before they are written or forwarded, with the `RedactorFactory` the
  composition root gives (lot AA's `createRedactor`; `noRedaction` until then).
- Settings: `ACORN_LOG_RETENTION_REVISIONS`, `ACORN_LOG_MAX_FILE_BYTES`, `ACORN_LOG_SEGMENTS`,
  `ACORN_LOG_FORWARD_FILE` (JSON of one `LogForwarderSettings` or a list), `ACORN_EDGE_STATS=false`.

Tests: `bun test tests/unit` (rotation, retention, batching, forwarders, aggregator, collector);
`tests/integration` runs a real `acorn-caddy-lotab` (Docker).
