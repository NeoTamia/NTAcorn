import { describe, expect, test } from "bun:test";
import { AcornError, type DesiredRuntimeState } from "@neotamia/ntacorn-contracts";
import type { DesiredRuntimeRead } from "@neotamia/ntacorn-database";
import { createFakeAgent, emptyReconcileReport, testIds } from "@neotamia/ntacorn-test-utils";
import { reconcileAtStart } from "@/agent/reconcile";

const instanceId = testIds().instanceId;
const state: DesiredRuntimeState = { instanceId, deployments: [], networks: [{ name: "acorn-e-1", edge: true }] };

function setup(read: () => Promise<DesiredRuntimeRead>) {
  const calls: string[] = [];
  const lines: { level: string; event: string; fields: Record<string, unknown> }[] = [];
  const agent = createFakeAgent();
  const reconcile = agent.reconcile.bind(agent);
  agent.reconcile = async (desired, ctx) => {
    calls.push("reconcile");
    return reconcile(desired, ctx);
  };
  const options = {
    pipeline: {
      recoverInterrupted: async () => {
        calls.push("recover");
        return [];
      },
    },
    repositories: {
      deployments: {
        desiredRuntimeState: async () => {
          calls.push("read");
          return read();
        },
      },
    } as never,
    agent,
    instanceId,
    log: (level: string, event: string, fields: object = {}) => {
      lines.push({ level, event, fields: { ...fields } });
    },
  };
  return { calls, lines, agent, options };
}

describe("reconcileAtStart (NTA-82)", () => {
  test("recovers expired leases first, then reconciles the full desired state and logs the report", async () => {
    const { calls, lines, agent, options } = setup(async () => ({ state, skipped: [] }));
    agent.reconcileBehaviour = {
      ...emptyReconcileReport(),
      orphanProjectsRemoved: ["acorn-r-1"],
      errors: [{ code: "EDGE_UNAVAILABLE", message: "edge acorn-caddy is not running" }],
    };
    const report = await reconcileAtStart(options);
    expect(calls).toEqual(["recover", "read", "reconcile"]);
    expect(agent.reconciled).toEqual([state]);
    expect(report?.orphanProjectsRemoved).toEqual(["acorn-r-1"]);
    expect(lines.map(line => line.event)).toEqual([
      "runtime.orphan_removed",
      "runtime.reconcile_error",
      "runtime.reconciled",
    ]);
    expect(lines.at(-1)).toMatchObject({
      level: "warn",
      fields: { orphanProjectsRemoved: 1, errors: 1, partial: false },
    });
    expect(JSON.stringify(lines)).not.toContain("is not running");
  });

  test("passes a partial state on and reports the skipped deployments", async () => {
    const skipped = [{ deploymentId: testIds().resourceId, reason: "invalid_snapshot" as const }];
    const { lines, agent, options } = setup(async () => ({ state: { ...state, partial: true }, skipped }));
    await reconcileAtStart(options);
    expect(agent.reconciled[0]?.partial).toBe(true);
    expect(lines[0]).toMatchObject({ event: "runtime.reconcile_deployment_skipped", fields: skipped[0] });
  });

  test("does not reconcile when the desired state cannot be read", async () => {
    const { calls, lines, options } = setup(async () => {
      throw new Error("connection to postgres://app:secret@db failed");
    });
    expect(await reconcileAtStart(options)).toBeNull();
    expect(calls).toEqual(["recover", "read"]);
    expect(lines).toEqual([
      {
        level: "error",
        event: "runtime.reconcile_skipped",
        fields: { errorType: "Error", reason: "desired_state_unreadable" },
      },
    ]);
  });

  test("never throws: a failed recovery or reconcile is logged", async () => {
    const { lines, agent, options } = setup(async () => ({ state, skipped: [] }));
    options.pipeline.recoverInterrupted = async () => {
      throw new AcornError("INTERNAL_ERROR", "database down");
    };
    agent.reconcileBehaviour = new AcornError("RUNTIME_UNAVAILABLE", "Docker socket refused");
    expect(await reconcileAtStart(options)).toBeNull();
    expect(lines.map(line => [line.event, line.fields.errorCode])).toEqual([
      ["runtime.recover_failed", "INTERNAL_ERROR"],
      ["runtime.reconcile_failed", "RUNTIME_UNAVAILABLE"],
    ]);
  });
});
