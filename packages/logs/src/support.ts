// Helpers shared by the parts of @neotamia/ntacorn-logs.

/** Scalar fields of a log event: ids, counts and error types, never a line nor a message. */
export interface LogsLogFields {
  deploymentId?: string;
  resourceId?: string;
  host?: string;
  kind?: string;
  reason?: string;
  count?: number;
  status?: number;
  errorType?: string;
  errorCode?: string;
}

/** The structured logger of the app that runs the store (the agent, or the API for the LocalAgent). */
export type LogsLogger = (level: "info" | "warn" | "error", event: string, fields?: LogsLogFields) => void;

/** Error type and stable code of an error, never its message. */
export function errorFields(error: unknown): { errorType: string; errorCode?: string } {
  const errorType = error instanceof Error ? error.name : "UnknownError";
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z_]+$/.test(code) ? { errorType, errorCode: code } : { errorType };
}

/**
 * An idle follow cut by the HTTP client's timeout: the stream is simply read again, without
 * reporting a failure.
 */
export const isIdleTimeout = (error: unknown): boolean => error instanceof Error && error.name === "TimeoutError";

/** Resolves after `ms`, or as soon as the signal aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Whole seconds and the nine-digit fraction of an RFC 3339 timestamp. */
function split(value: string): { seconds: number; fraction: string } {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$/.exec(value);
  const seconds = Date.parse(`${match?.[1] ?? value}${match?.[3] ?? ""}`);
  return { seconds, fraction: (match?.[2] ?? "").padEnd(9, "0").slice(0, 9) };
}

/**
 * RFC 3339 timestamps compared to the nanosecond, whatever the width of their fraction (Docker
 * writes nine digits, `toISOString` three). Negative when `a` is earlier.
 */
export function compareTimestamps(a: string, b: string): number {
  const left = split(a);
  const right = split(b);
  if (left.seconds !== right.seconds) return left.seconds - right.seconds;
  return left.fraction < right.fraction ? -1 : left.fraction > right.fraction ? 1 : 0;
}

/** Masks secret values in a line (M5-D). */
export type RedactLine = (line: string) => string;

/**
 * Builds the redaction of one deployment from the values of its secrets. Lot AA provides
 * `createRedactor` (@neotamia/ntacorn-secrets/redact); the composition roots plug it in as
 * `values => { const redactor = createRedactor(values); return line => redactor.redact(line); }`.
 */
export type RedactorFactory = (values: readonly string[]) => RedactLine;

/** No masking: the default until the composition roots plug lot AA's redactor in. */
export const noRedaction: RedactorFactory = () => line => line;
