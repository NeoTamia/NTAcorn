import { AcornError, ERROR_CODES, ERROR_DETAILS, type ErrorCode } from "@neotamia/ntacorn-contracts";

// How the agent's failures reach the control plane: always as an AcornError with a stable code and
// a message safe to store in deployments.error and to show in the CLI (no raw transport text).
//
// - no answer (connection refused or reset, timeout, stream cut): AGENT_UNREACHABLE;
// - TLS or identity failure (mtlsFetch): AGENT_REJECTED, as thrown by the transport;
// - a problem document or an unexpected answer: AGENT_REJECTED, with the agent's code in details,
//   except OPERATION_NOT_FOUND, which the operation runner handles;
// - the `error` entry of an operation journal: its own code (BUILD_FAILED, HEALTHCHECK_FAILED...),
//   since the agent reports AcornErrors that way and anything else as INTERNAL_ERROR.

const KNOWN_CODES = new Set<string>(ERROR_CODES);
const MAX_DETAIL = 300;

export const isErrorCode = (value: unknown): value is ErrorCode => typeof value === "string" && KNOWN_CODES.has(value);

/** Printable text of at most `max` characters, or undefined. */
function safeText(value: unknown, max = MAX_DETAIL): string | undefined {
  if (typeof value !== "string") return undefined;
  // oxlint-disable-next-line no-control-regex -- strips control characters from the agent's text
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (text.length === 0) return undefined;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** AcornError for an HTTP answer of the agent that is not the expected success. */
export function problemError(status: number, body: unknown): AcornError {
  const problem = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const code = isErrorCode(problem.code) ? problem.code : undefined;
  if (code === "OPERATION_NOT_FOUND") return new AcornError("OPERATION_NOT_FOUND", ERROR_DETAILS[code].title);
  const detail = safeText(problem.detail);
  const reason = code ? ERROR_DETAILS[code].title : `HTTP ${status}`;
  return new AcornError(
    "AGENT_REJECTED",
    `Agent rejected the request: ${reason}${detail ? ` (${detail})` : ""}`,
    code ? { status, agentCode: code } : { status }
  );
}

/** The `error` entry of an operation journal, with its own code. */
export function operationError(error: { code: string; message: string }): AcornError {
  const code = isErrorCode(error.code) ? error.code : "INTERNAL_ERROR";
  return new AcornError(code, safeText(error.message, 2000) ?? ERROR_DETAILS[code].title);
}

/** A call that got no usable answer. AcornErrors (TLS rejection by mtlsFetch) are kept. */
export function transportError(error: unknown): AcornError {
  if (error instanceof AcornError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError") return new AcornError("AGENT_UNREACHABLE", "The agent did not answer in time");
  const code = (error as { code?: unknown } | null)?.code;
  return new AcornError(
    "AGENT_UNREACHABLE",
    "The agent could not be reached",
    typeof code === "string" && /^[A-Z_]{2,40}$/.test(code) ? { networkCode: code } : undefined
  );
}

export const invalidAnswer = (what: string): AcornError =>
  new AcornError("AGENT_REJECTED", `The agent sent an invalid ${what}`);

export const isUnreachable = (error: unknown): boolean =>
  error instanceof AcornError && error.code === "AGENT_UNREACHABLE";
