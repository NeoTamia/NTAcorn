import { describe, expect, test } from "bun:test";
import type { CiState } from "@neotamia/ntacorn-contracts";
import { checkRunState, combineCiStates } from "@/index";

type Run = { status: string; conclusion: string | null };
const run = (status: string, conclusion: string | null = null): Run => ({ status, conclusion });
const none = { state: "pending", totalCount: 0 };
const statuses = (state: string, totalCount = 2) => ({ state, totalCount });

describe("checkRunState", () => {
  test.each([
    ["queued", null, "pending"],
    ["in_progress", null, "pending"],
    ["waiting", null, "pending"],
    ["requested", null, "pending"],
    ["pending", null, "pending"],
    ["completed", "success", "success"],
    ["completed", "neutral", "success"],
    ["completed", "skipped", "success"],
    ["completed", "failure", "failure"],
    ["completed", "cancelled", "failure"],
    ["completed", "timed_out", "failure"],
    ["completed", "action_required", "failure"],
    ["completed", "stale", "failure"],
    ["completed", "startup_failure", "failure"],
    ["completed", null, "failure"],
  ] as const)("%s / %s is %s", (status, conclusion, state) => {
    expect(checkRunState({ status, conclusion })).toBe(state);
  });
});

describe("combineCiStates", () => {
  test.each<[string, Run[], { state: string; totalCount: number }, CiState]>([
    // No CI at all: GitHub's combined state is pending without statuses, which counts as none.
    ["no check run, no status", [], none, "success"],
    ["only passing check runs", [run("completed", "success"), run("completed", "skipped")], none, "success"],
    ["only a passing status", [], statuses("success"), "success"],
    ["passing check runs and status", [run("completed", "neutral")], statuses("success"), "success"],
    ["a running check run", [run("completed", "success"), run("in_progress")], statuses("success"), "pending"],
    ["a queued check run, no status", [run("queued")], none, "pending"],
    ["a pending status", [run("completed", "success")], statuses("pending"), "pending"],
    ["only a pending status", [], statuses("pending", 1), "pending"],
    ["a failed check run", [run("completed", "failure")], none, "failure"],
    ["a failed check run beside a running one", [run("completed", "failure"), run("in_progress")], none, "failure"],
    [
      "a cancelled check run",
      [run("completed", "success"), run("completed", "cancelled")],
      statuses("success"),
      "failure",
    ],
    ["a failed status", [run("completed", "success")], statuses("failure"), "failure"],
    ["an errored status", [], statuses("error"), "failure"],
    ["a failed status while a check runs", [run("queued")], statuses("failure"), "failure"],
    ["an unknown status state", [], statuses("weird"), "pending"],
  ])("%s", (_case, checkRuns, combinedStatus, state) => {
    expect(combineCiStates({ checkRuns, combinedStatus })).toBe(state);
  });
});
