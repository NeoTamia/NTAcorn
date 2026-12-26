import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, HostnameSchema, IdSchema, TimestampStringSchema } from "./common";
import { LogLineSchema, type LogLine } from "./ports";

// Logs and edge statistics of M5 (spec M5 2, M5-E to M5-G, NTA-70, NTA-40). File logs live on the
// node, written by the agent per deployment and read through it; forwarders push them in batches
// to Loki or an OTLP collector; the edge's access logs give per-host statistics.

const strict = { additionalProperties: false } as const;
const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);

export const LOG_STREAMS = ["build", "stdout", "stderr"] as const;
export const LogStreamSchema = Type.Enum(LOG_STREAMS);
export type LogStream = Static<typeof LogStreamSchema>;

/**
 * Retention of file logs (M5-E): the last 10 deployments of each resource, each file rotated at
 * 50 MiB with 3 segments kept. Configurable per agent.
 */
export const LOG_RETENTION_DEFAULTS = { revisions: 10, maxFileBytes: 52_428_800, segments: 3 } as const;
/** Batching of the forwarders (M5-F): every second or 500 lines, within a bounded buffer. */
export const LOG_FORWARD_DEFAULTS = { intervalMs: 1_000, maxLines: 500, bufferLines: 10_000 } as const;

/** `<state>/logs/<resourceId>/<deploymentId>/<stream>.log` (M5-E), relative to the agent state dir. */
export const deploymentLogPath = (resourceId: string, deploymentId: string, stream: LogStream): string =>
  `logs/${resourceId}/${deploymentId}/${stream}.log`;

/** What a log file belongs to. */
export const LogTargetSchema = Type.Object(
  {
    projectId: IdSchema,
    environmentId: IdSchema,
    resourceId: IdSchema,
    deploymentId: IdSchema,
    revision: Type.Integer({ minimum: 1 }),
  },
  strict
);
export type LogTarget = Static<typeof LogTargetSchema>;

/** Lines of one stream: from line `offset` (0-based), at most `limit`; `tail` takes the last lines instead. */
export const LogRangeSchema = Type.Object(
  {
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
    tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  },
  strict
);
export type LogRange = Static<typeof LogRangeSchema>;

/**
 * File log store of the agent (spec M5 2, M5-E). Lines are redacted before `append` (M5-D).
 * Rotation by size happens on append; `prune` keeps the `keep` most recent deployments.
 */
export interface LogStore {
  append(target: LogTarget, lines: LogLine[]): Promise<void>;
  read(deploymentId: string, stream: LogStream, range: LogRange): AsyncIterable<LogLine>;
  /** Removes the logs of every deployment of the resource but the `keep` most recent. Returns their ids. */
  prune(resourceId: string, keep: number): Promise<string[]>;
}

/** A line with what it belongs to, as a forwarder sends it (labels of Loki, attributes of OTLP). */
export const ForwardedLogLineSchema = Type.Object({ ...LogLineSchema.properties, target: LogTargetSchema }, strict);
export type ForwardedLogLine = Static<typeof ForwardedLogLineSchema>;

/** Pushes batches to a log backend (M5-F). Throws on a refused batch; the caller retries within its buffer. */
export interface LogForwarder {
  readonly kind: LogForwarderKind;
  push(batch: ForwardedLogLine[]): Promise<void>;
}

export const LogForwarderKindSchema = Type.Enum(["loki", "otlp"]);
export type LogForwarderKind = Static<typeof LogForwarderKindSchema>;

/** Where an agent forwards runtime logs (M5-F). Credentials go through the agent's files, not here. */
export const LogForwarderSettingsSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("loki"),
      /** Base URL; the push API is `<url>/loki/api/v1/push`. */
      url: Type.String({ pattern: "^https?://", maxLength: 2048 }),
      tenantId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      labels: Type.Optional(Type.Record(Type.String(), Type.String())),
    },
    strict
  ),
  Type.Object(
    {
      kind: Type.Literal("otlp"),
      /** Base URL; logs go to `<url>/v1/logs` (OTLP/HTTP, JSON). */
      url: Type.String({ pattern: "^https?://", maxLength: 2048 }),
      headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    },
    strict
  ),
]);
export type LogForwarderSettings = Static<typeof LogForwarderSettingsSchema>;

// Agent side (M5-E): GET of a deployment's file logs.

/** GET /v1/deployments/:deploymentId/logs on the agent. */
export const AgentDeploymentLogsQuerySchema = Type.Object(
  { resourceId: IdSchema, stream: LogStreamSchema, ...LogRangeSchema.properties },
  strict
);
export type AgentDeploymentLogsQuery = Static<typeof AgentDeploymentLogsQuerySchema>;

/** One page of a log file. `nextOffset` is absent at the end of the file. */
export const DeploymentLogPageSchema = Type.Object(
  { items: Type.Array(LogLineSchema), nextOffset: Type.Optional(Type.Integer({ minimum: 0 })) },
  strict
);
export type DeploymentLogPage = Static<typeof DeploymentLogPageSchema>;

// Edge statistics (M5-G): the agent aggregates the JSON access logs of acorn-caddy per host and
// minute; the control plane stores hourly aggregates.

const Count = Type.Integer({ minimum: 0 });
const Metrics = {
  requests: Count,
  status2xx: Count,
  status3xx: Count,
  status4xx: Count,
  status5xx: Count,
  bytesOut: Count,
  /** 95th percentile of the request duration, in milliseconds. Absent without requests. */
  p95Ms: Type.Optional(Type.Number({ minimum: 0 })),
};

/** One minute of one host, as the agent reports it (port payload: ISO strings). */
export const EdgeStatsMinuteSchema = Type.Object(
  { host: HostnameSchema, minute: TimestampStringSchema, ...Metrics },
  strict
);
export type EdgeStatsMinute = Static<typeof EdgeStatsMinuteSchema>;

/** GET /v1/edge/stats on the agent: minutes after `since`, oldest first. */
export const AgentEdgeStatsQuerySchema = Type.Object({ since: Type.Optional(TimestampStringSchema) }, strict);
export type AgentEdgeStatsQuery = Static<typeof AgentEdgeStatsQuerySchema>;
export const AgentEdgeStatsSchema = Type.Object({ items: Type.Array(EdgeStatsMinuteSchema) }, strict);
export type AgentEdgeStats = Static<typeof AgentEdgeStatsSchema>;

/** An hour of one host on one server (spec M5 2, `edge_stats_hourly`). */
export const EdgeStatsHourlySchema = Type.Object(
  { serverId: IdSchema, host: HostnameSchema, hour: DateTimeSchema, ...Metrics },
  strict
);
export type EdgeStatsHourly = StaticDecode<typeof EdgeStatsHourlySchema>;
export const EdgeStatsListSchema = list(EdgeStatsHourlySchema);
export type EdgeStatsList = StaticDecode<typeof EdgeStatsListSchema>;

/** GET /edge/stats and GET /domains/:domainId/stats. Default: the last 24 hours. */
export const EdgeStatsQuerySchema = Type.Object(
  {
    host: Type.Optional(HostnameSchema),
    serverId: Type.Optional(IdSchema),
    since: Type.Optional(Type.String({ format: "date-time" })),
    until: Type.Optional(Type.String({ format: "date-time" })),
  },
  strict
);
export type EdgeStatsQuery = Static<typeof EdgeStatsQuerySchema>;
