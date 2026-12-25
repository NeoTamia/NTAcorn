/** An error whose message is safe to print as is. `exitCode` 2 means a usage error. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1
  ) {
    super(message);
    this.name = "CliError";
  }
}

export const usageError = (message: string): CliError => new CliError(message, 2);

interface ProblemLike {
  code?: unknown;
  title?: unknown;
  detail?: unknown;
  /** Set by the API on 422 validation problems. */
  property?: unknown;
}

const UNREACHABLE = {
  message: "Cannot reach the NTAcorn API. Check the URL given to `acorn login` or ACORN_URL.",
  exitCode: 1,
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * Turns an Eden error (status plus problem document), a network failure or a CliError into one line.
 * Anything else stays generic: its message could carry a URL or a header.
 */
export function describeError(error: unknown): { message: string; exitCode: number } {
  if (error instanceof CliError) return { message: error.message, exitCode: error.exitCode };
  // Eden reports a failed fetch as a 503 whose value is the thrown error.
  if (error instanceof TypeError || (isRecord(error) && error.value instanceof Error)) return UNREACHABLE;
  if (isRecord(error) && typeof error.status === "number" && "value" in error) {
    const problem: ProblemLike = isRecord(error.value) ? error.value : {};
    const title = typeof problem.title === "string" ? problem.title : `HTTP ${error.status}`;
    const code = typeof problem.code === "string" ? ` (${problem.code})` : "";
    const detail = typeof problem.detail === "string" ? `: ${problem.detail}` : "";
    const property = typeof problem.property === "string" ? ` (at ${problem.property})` : "";
    const hint = error.status === 401 ? "\nRun `acorn login` or set ACORN_TOKEN." : "";
    return { message: `${title}${code}${detail}${property}${hint}`, exitCode: 1 };
  }
  return { message: "Unexpected error.", exitCode: 1 };
}
