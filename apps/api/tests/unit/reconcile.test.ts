import { describe, expect, test } from "bun:test";
import { AcornError, LOCAL_SERVER_ID, type DesiredRuntimeState, type Server } from "@neotamia/ntacorn-contracts";
import type { DesiredRuntimeRead } from "@neotamia/ntacorn-database";
import { createFakeAgent, emptyReconcileReport, testIds, type FakeAgent } from "@neotamia/ntacorn-test-utils";
import { reconcileAtStart, reconcileServer } from "@/agent/reconcile";

const instanceId = testIds().instanceId;
const state: DesiredRuntimeState = { instanceId, deployments: [], networks: [{ name: "acorn-e-1", edge: true }] };
const REMOTE_ID = "0194d2f0-0000-7000-8000-0000000000aa";

const server = (id: string, kind: Server["kind"], status: Server["status"]): Server => ({
  id,
  slug: kind === "local" ? "local" : "node-2",
  name: id,
  kind,
  status,
  createdAt: new Date(),
  updatedAt: new Date(),
});

function setup(
  read: () => Promise<DesiredRuntimeRead>,
  servers: Server[] = [server(LOCAL_SERVER_ID, "local", "online")]
) {
  const calls: string[] = [];
  const lines: { level: string; event: string; fields: Record<string, unknown> }[] = [];
  const agents = new Map<string, FakeAgent>();
  for (const entry of servers) {
    const agent = createFakeAgent();
    const reconcile = agent.reconcile.bind(agent);
    agent.reconcile = async (desired, ctx) => {
      calls.push(`reconcile:${entry.slug}`);
      return reconcile(desired, ctx);
    };
    agents.set(entry.id, agent);
  }
  const reads: (string | undefined)[] = [];
  const options = {
    pipeline: {
      recoverInterrupted: async () => {
        calls.push("recover");
        return [];
      },
    },
    repositories: {
      deployments: {
        desiredRuntimeState: async (_instanceId: string, scope?: { serverId?: string }) => {
          calls.push("read");
          reads.push(scope?.serverId);
          return read();
        },
      },
      servers: { list: async () => servers },
    } as never,
    agents: { agentOf: (entry: Server) => agents.get(entry.id) ?? null },
    instanceId,
    log: (level: string, event: string, fields: object = {}) => {
      lines.push({ level, event, fields: { ...fields } });
    },
  };
  const local = agents.get(LOCAL_SERVER_ID) ?? createFakeAgent();
  return { calls, lines, agent: local, agents, reads, options };
}

describe("reconcileAtStart (NTA-82)", () => {
  test("recovers expired leases first, then reconciles the full desired state and logs the report", async () => {
    const { calls, lines, agent, options } = setup(async () => ({ state, skipped: [] }));
    agent.reconcileBehaviour = {
      ...emptyReconcileReport(),
      orphanProjectsRemoved: ["acorn-r-1"],
      errors: [{ code: "EDGE_UNAVAILABLE", message: "edge acorn-caddy is not running" }],
    };
    const report = (await reconcileAtStart(options)).get(LOCAL_SERVER_ID);
    expect(calls).toEqual(["recover", "read", "reconcile:local"]);
    expect(agent.reconciled).toEqual([state]);
    expect(report?.orphanProjectsRemoved).toEqual(["acorn-r-1"]);
    expect(lines.map(line => line.event)).toEqual([
      "runtime.orphan_removed",
      "runtime.reconcile_error",
      "runtime.reconciled",
    ]);
    expect(lines.at(-1)).toMatchObject({
      level: "warn",
      fields: { orphanProjectsRemoved: 1, errors: 1, partial: false, serverId: LOCAL_SERVER_ID },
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
    expect((await reconcileAtStart(options)).get(LOCAL_SERVER_ID)).toBeNull();
    expect(calls).toEqual(["recover", "read"]);
    expect(lines).toEqual([
      {
        level: "error",
        event: "runtime.reconcile_skipped",
        fields: { errorType: "Error", serverId: LOCAL_SERVER_ID, reason: "desired_state_unreadable" },
      },
    ]);
  });

  test("never throws: a failed recovery or reconcile is logged", async () => {
    const { lines, agent, options } = setup(async () => ({ state, skipped: [] }));
    options.pipeline.recoverInterrupted = async () => {
      throw new AcornError("INTERNAL_ERROR", "database down");
    };
    agent.reconcileBehaviour = new AcornError("RUNTIME_UNAVAILABLE", "Docker socket refused");
    expect((await reconcileAtStart(options)).get(LOCAL_SERVER_ID)).toBeNull();
    expect(lines.map(line => [line.event, line.fields.errorCode])).toEqual([
      ["runtime.recover_failed", "INTERNAL_ERROR"],
      ["runtime.reconcile_failed", "RUNTIME_UNAVAILABLE"],
    ]);
  });

  test("reconciles each online server with its own desired state, and skips the others", async () => {
    const servers = [
      server(LOCAL_SERVER_ID, "local", "online"),
      server(REMOTE_ID, "remote", "online"),
      server("0194d2f0-0000-7000-8000-0000000000bb", "remote", "offline"),
    ];
    const { calls, reads, agents, options } = setup(async () => ({ state, skipped: [] }), servers);
    const reports = await reconcileAtStart(options);
    expect([...reports.keys()].toSorted()).toEqual([LOCAL_SERVER_ID, REMOTE_ID].toSorted());
    expect(reads.toSorted()).toEqual([LOCAL_SERVER_ID, REMOTE_ID].toSorted());
    expect(calls.filter(call => call.startsWith("reconcile")).toSorted()).toEqual([
      "reconcile:local",
      "reconcile:node-2",
    ]);
    expect(agents.get("0194d2f0-0000-7000-8000-0000000000bb")?.reconciled).toEqual([]);
  });

  test("skips a server without an agent (ACORN_LOCAL_AGENT=false)", async () => {
    const { options, calls } = setup(async () => ({ state, skipped: [] }));
    const reports = await reconcileAtStart({ ...options, agents: { agentOf: () => null } });
    expect(reports.size).toBe(0);
    expect(calls).toEqual(["recover"]);
  });
});

describe("reconcileServer", () => {
  test("a repair-only reconcile sends the state partial, so nothing is removed", async () => {
    const agent = createFakeAgent();
    await reconcileServer({
      repositories: { deployments: { desiredRuntimeState: async () => ({ state, skipped: [] }) } } as never,
      agent,
      instanceId,
      serverId: REMOTE_ID,
      repairOnly: true,
      log: () => undefined,
    });
    expect(agent.reconciled).toEqual([{ ...state, partial: true }]);
  });
});
