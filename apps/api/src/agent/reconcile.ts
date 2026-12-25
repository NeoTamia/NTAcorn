import {
  LOCAL_SERVER_ID,
  type AgentClient,
  type DesiredRuntimeState,
  type ReconcileReport,
} from "@neotamia/ntacorn-contracts";
import type { DeploymentPipeline } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";
import type { ServerAgents } from "./registry";

// Reconcile (spec 4.4, lot B, NTA-82; per server in M2): a node is repaired from what the database
// wants to run on it (missing networks, detached edge, orphan Compose projects of the instance). At
// start, deployments whose worker died are failed first, then every online server is reconciled.
// A server coming back online is reconciled too, while the worker runs: that reconcile only
// repairs, since a deployment the worker starts applying meanwhile would look orphan to a desired
// state read just before. Nothing here ever stops the API.

export interface ServerReconcileOptions {
  repositories: Pick<Repositories, "deployments">;
  agent: Pick<AgentClient, "reconcile">;
  instanceId: string;
  /** Server whose deployments make the desired state. Default the local server. */
  serverId?: string | undefined;
  /** Sends the state `partial`: repairs only, removes nothing. */
  repairOnly?: boolean | undefined;
  /** Aborts the reconcile (shutdown). It also stops after `timeoutMs`, default 120 s. */
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  log?: Logger | undefined;
}

/** Reconciles one server. Returns the report, or null when the reconcile could not run. Never throws. */
export async function reconcileServer(options: ServerReconcileOptions): Promise<ReconcileReport | null> {
  const log = options.log ?? defaultLog;
  const serverId = options.serverId ?? LOCAL_SERVER_ID;

  let state: DesiredRuntimeState;
  try {
    const desired = await options.repositories.deployments.desiredRuntimeState(options.instanceId, { serverId });
    for (const entry of desired.skipped)
      log("warn", "runtime.reconcile_deployment_skipped", {
        serverId,
        deploymentId: entry.deploymentId,
        reason: entry.reason,
      });
    state = options.repairOnly ? { ...desired.state, partial: true } : desired.state;
  } catch (error) {
    // Without the desired state, any project would look orphan: reconcile does not run at all.
    log("error", "runtime.reconcile_skipped", { ...errorFields(error), serverId, reason: "desired_state_unreadable" });
    return null;
  }

  const signals = [AbortSignal.timeout(options.timeoutMs ?? 120_000)];
  if (options.signal) signals.push(options.signal);
  let report: ReconcileReport;
  try {
    report = await options.agent.reconcile(state, { signal: AbortSignal.any(signals), emit: () => undefined });
  } catch (error) {
    log("error", "runtime.reconcile_failed", { ...errorFields(error), serverId });
    return null;
  }

  for (const runtimeProject of report.orphanProjectsRemoved)
    log("info", "runtime.orphan_removed", { serverId, runtimeProject });
  for (const network of report.networksCreated) log("info", "runtime.network_created", { serverId, network });
  for (const network of report.networksRemoved) log("info", "runtime.network_removed", { serverId, network });
  for (const network of report.edgeAttached) log("info", "runtime.edge_attached", { serverId, network });
  for (const network of report.edgeDetached) log("info", "runtime.edge_detached", { serverId, network });
  // Error messages stay out of the logs; their stable code is enough to look for the cause.
  for (const entry of report.errors)
    log(
      "warn",
      "runtime.reconcile_error",
      /^[A-Z_]+$/.test(entry.code) ? { serverId, errorCode: entry.code } : { serverId }
    );
  log(report.errors.length > 0 ? "warn" : "info", "runtime.reconciled", {
    instanceId: options.instanceId,
    serverId,
    count: state.deployments.length,
    partial: state.partial === true,
    networksCreated: report.networksCreated.length,
    networksRemoved: report.networksRemoved.length,
    edgeAttached: report.edgeAttached.length,
    edgeDetached: report.edgeDetached.length,
    orphanProjectsRemoved: report.orphanProjectsRemoved.length,
    errors: report.errors.length,
  });
  return report;
}

export interface StartupReconcileOptions {
  pipeline: Pick<DeploymentPipeline, "recoverInterrupted">;
  repositories: Pick<Repositories, "deployments" | "servers">;
  agents: Pick<ServerAgents, "agentOf">;
  instanceId: string;
  signal?: AbortSignal | undefined;
  /** Per server, default 120 s. */
  timeoutMs?: number | undefined;
  log?: Logger | undefined;
}

/**
 * Reconcile at start: recovers interrupted deployments, then reconciles every online server that
 * has an agent, in parallel. Returns the report of each server (null when it could not run).
 */
export async function reconcileAtStart(options: StartupReconcileOptions): Promise<Map<string, ReconcileReport | null>> {
  const log = options.log ?? defaultLog;
  try {
    const interrupted = await options.pipeline.recoverInterrupted();
    if (interrupted.length > 0) log("warn", "worker.recovered_interrupted", { count: interrupted.length });
  } catch (error) {
    // The desired state still holds the deployments left in flight: they are kept, not removed.
    log("error", "runtime.recover_failed", errorFields(error));
  }

  const reports = new Map<string, ReconcileReport | null>();
  let servers;
  try {
    servers = await options.repositories.servers.list();
  } catch (error) {
    log("error", "runtime.reconcile_skipped", { ...errorFields(error), reason: "servers_unreadable" });
    return reports;
  }
  await Promise.all(
    servers
      .filter(server => server.status === "online")
      .map(async server => {
        const agent = options.agents.agentOf(server);
        if (!agent) return;
        reports.set(
          server.id,
          await reconcileServer({
            repositories: options.repositories,
            agent,
            instanceId: options.instanceId,
            serverId: server.id,
            signal: options.signal,
            timeoutMs: options.timeoutMs,
            log,
          })
        );
      })
  );
  return reports;
}
