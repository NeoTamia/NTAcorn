import type { CiState } from "@neotamia/ntacorn-contracts";

// The CI gate (M3-H) on GitHub: every check run of the commit and its combined commit status.
//
// Rule of combineCiStates, in this order:
// 1. failure: a completed check run whose conclusion is not success, neutral or skipped (failure,
//    cancelled, timed_out, action_required, stale, startup_failure, or none), or a combined status
//    of failure or error. One failure decides: the gate drops the trigger without waiting for the
//    other checks.
// 2. pending: a check run that is not completed (queued, in_progress, waiting, requested, pending),
//    or a combined status of pending that covers at least one status.
// 3. success: everything else, including a commit without any check run nor status. GitHub reports
//    a combined status of pending when no status exists at all; `totalCount: 0` therefore counts
//    as "no status CI" rather than as pending, so a repository without CI deploys.

/** Conclusions of a completed check run that let a deployment go. */
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

/** State of one check run (or check suite) from its `status` and `conclusion`. */
export function checkRunState(run: { status: string; conclusion: string | null }): CiState {
  if (run.status !== "completed") return "pending";
  return run.conclusion !== null && PASSING_CONCLUSIONS.has(run.conclusion) ? "success" : "failure";
}

/**
 * Combined CI state of a commit from its check runs and its combined status (M3-H): failure as soon
 * as one check or the combined status fails, pending while one is running, success otherwise (no
 * CI at all included). See the rule at the top of this file.
 */
export function combineCiStates(input: {
  checkRuns: { status: string; conclusion: string | null }[];
  combinedStatus: { state: string; totalCount: number };
}): CiState {
  const runs = new Set(input.checkRuns.map(checkRunState));
  const hasStatuses = input.combinedStatus.totalCount > 0;
  const status = input.combinedStatus.state;
  if (runs.has("failure") || (hasStatuses && (status === "failure" || status === "error"))) return "failure";
  if (runs.has("pending") || (hasStatuses && status !== "success")) return "pending";
  return "success";
}
