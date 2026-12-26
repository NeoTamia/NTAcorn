// Structured logs of the agent, one JSON line per event, as in apps/api. Fields are explicit
// scalars: request bodies, headers, URLs, tokens, credentials, keys and error messages never reach
// a log line.

export interface LogFields {
  operationId?: string;
  kind?: string;
  deploymentId?: string;
  resourceId?: string;
  serverId?: string;
  instanceId?: string;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
  host?: string;
  port?: number;
  outcome?: string;
  reason?: string;
  count?: number;
  errorType?: string;
  /** Stable AcornError code, never its message. */
  errorCode?: string;
  notAfter?: string;
  fingerprint?: string;
  /** A manual certificate of the edge (M5-L). */
  certificateId?: string;
}

export type Logger = (level: "info" | "warn" | "error", event: string, fields?: LogFields) => void;

export const log: Logger = (level, event, fields = {}) => {
  const line = JSON.stringify({ time: new Date().toISOString(), level, service: "agent", event, ...fields });
  if (level === "error") console.error(line);
  else console.info(line);
};

/** A logger that drops everything (tests). */
export const silentLog: Logger = () => undefined;

/** Scalar fields describing an error without its message. */
export function errorFields(error: unknown): { errorType: string; errorCode?: string } {
  const errorType = error instanceof Error ? error.name : "UnknownError";
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z_]+$/.test(code) ? { errorType, errorCode: code } : { errorType };
}
