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

/** What to do next, for the M2 codes whose title alone does not say it (spec M2 2.3, 3.4). */
const HINTS: Record<string, string> = {
  SERVER_IN_USE:
    "Environments still deploy to this server. Move them with `acorn env update <env> --server <other>`, " +
    "or delete them, then remove the server again.",
  ENVIRONMENT_HAS_DEPLOYMENTS:
    "An environment moves to another server only without active or running deployments. " +
    "Stop or delete its resources first (`acorn resource delete <resource>`).",
  NETWORK_SCOPE_SPANS_SERVERS:
    "The project shares one network across its environments, so they must all run on the same server. " +
    "Keep them together, or switch with `acorn project update --network-scope environment` first.",
  AGENT_UNREACHABLE:
    "The control plane cannot reach the agent of this server. Check that acorn-agent runs on the node " +
    "and that `acorn server list` shows it online.",
  JOIN_TOKEN_INVALID: "Join tokens work once and expire. Get a new one with `acorn server token <server>`.",
  UNAUTHORIZED: "Run `acorn login` or set ACORN_TOKEN.",
  // M4 (spec M4 3): authentication.
  UNAUTHENTICATED: "Run `acorn login` or set ACORN_TOKEN.",
  TOKEN_EXPIRED: "The API token expired. Run `acorn login` again for a new one.",
  TWO_FACTOR_REQUIRED: "Enable a second factor (TOTP or passkey) in the NTAcorn UI, then try again.",
  RATE_LIMITED: "Too many attempts. Wait a few minutes before trying again.",
  // M3 (spec M3 3): Git integration and previews.
  GIT_APP_NOT_CONFIGURED: "This instance has no GitHub App yet. Create it with `acorn git app setup`.",
  REPOSITORY_NOT_ACCESSIBLE:
    "No installation of the GitHub App reaches this repository. Install the App on its account and grant it " +
    "the repository on GitHub, then check `acorn git repos`.",
  GIT_INSTALLATION_NOT_ALLOWED:
    "This project may not link repositories of that installation. An owner or an admin allows it with " +
    "`acorn project installations allow <installation> --project <project>`.",
  PREVIEW_LIMIT_REACHED:
    "The project runs as many previews as its policy allows. Destroy one with `acorn preview destroy <pr>`, " +
    "or raise the limit with `acorn preview policy --max <n>`.",
  PREVIEW_FORK_NOT_APPROVED:
    "Pull requests from forks never deploy on their own. Review the change, then run `acorn preview approve <pr> --sha <head commit>`.",
  TRIGGER_PATTERN_INVALID:
    "A pattern is a glob on the short branch or tag name, such as `main`, `release/*` or `v*`: " +
    "`*` stops at /, `**` does not, `?` is one character.",
  WEBHOOK_SIGNATURE_INVALID:
    "GitHub signs each webhook with the App's webhook secret; a delivery without a valid signature is refused.",
  NOT_IMPLEMENTED: "This version of the NTAcorn API does not serve it yet.",
};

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
    const known = typeof problem.code === "string" ? HINTS[problem.code] : undefined;
    const advice = known ?? (error.status === 401 ? HINTS.UNAUTHENTICATED : undefined);
    const hint = advice ? `\n${advice}` : "";
    return { message: `${title}${code}${detail}${property}${hint}`, exitCode: 1 };
  }
  return { message: "Unexpected error.", exitCode: 1 };
}

/** Status and problem code of an Eden error, to tell an expected answer (no link yet) from a failure. */
export function problemOf(error: unknown): { status: number; code?: string } | undefined {
  if (!isRecord(error) || typeof error.status !== "number" || !("value" in error)) return undefined;
  const code = isRecord(error.value) && typeof error.value.code === "string" ? error.value.code : undefined;
  return code === undefined ? { status: error.status } : { status: error.status, code };
}
