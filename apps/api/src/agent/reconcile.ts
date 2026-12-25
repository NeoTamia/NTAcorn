import type { AgentClient, ReconcileReport } from "@neotamia/ntacorn-contracts";
import type { DeploymentPipeline } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";

// Reconcile at start (spec 4.4 and lot B, NTA-82): deployments whose worker died are failed first,
// then the node is repaired from what the database wants to run (missing networks, detached edge,
// orphan Compose projects of the instance). Nothing here ever stops the API from starting.

export interface StartupReconcileOptions {
  pipeline: Pick<DeploymentPipeline, "recoverInterrupted">;
  repositories: Pick<Repositories, "deployments">;
  agent: Pick<AgentClient, "reconcile">;
  instanceId: string;
  /** Aborts the reconcile (shutdown). It also stops after `timeoutMs`, default 120 s. */
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  log?: Logger | undefined;
}

/** Returns the report, or null when the reconcile could not run. Never throws. */
export async function reconcileAtStart(options: StartupReconcileOptions): Promise<ReconcileReport | null> {
  const log = options.log ?? defaultLog;
  try {
    const interrupted = await options.pipeline.recoverInterrupted();
    if (interrupted.length > 0) log("warn", "worker.recovered_interrupted", { count: interrupted.length });
  } catch (error) {
    // The desired state still holds the deployments left in flight: they are kept, not removed.
    log("error", "runtime.recover_failed", errorFields(error));
  }

  let desired;
  try {
    desired = await options.repositories.deployments.desiredRuntimeState(options.instanceId);
  } catch (error) {
    // Without the desired state, any project would look orphan: reconcile does not run at all.
    log("error", "runtime.reconcile_skipped", { ...errorFields(error), reason: "desired_state_unreadable" });
    return null;
  }
  for (const entry of desired.skipped)
    log("warn", "runtime.reconcile_deployment_skipped", { deploymentId: entry.deploymentId, reason: entry.reason });

  const signals = [AbortSignal.timeout(options.timeoutMs ?? 120_000)];
  if (options.signal) signals.push(options.signal);
  let report: ReconcileReport;
  try {
    report = await options.agent.reconcile(desired.state, { signal: AbortSignal.any(signals), emit: () => undefined });
  } catch (error) {
    log("error", "runtime.reconcile_failed", errorFields(error));
    return null;
  }

  for (const runtimeProject of report.orphanProjectsRemoved) log("info", "runtime.orphan_removed", { runtimeProject });
  for (const network of report.networksCreated) log("info", "runtime.network_created", { network });
  for (const network of report.networksRemoved) log("info", "runtime.network_removed", { network });
  for (const network of report.edgeAttached) log("info", "runtime.edge_attached", { network });
  for (const network of report.edgeDetached) log("info", "runtime.edge_detached", { network });
  // Error messages stay out of the logs; their stable code is enough to look for the cause.
  for (const entry of report.errors)
    log("warn", "runtime.reconcile_error", /^[A-Z_]+$/.test(entry.code) ? { errorCode: entry.code } : {});
  log(report.errors.length > 0 ? "warn" : "info", "runtime.reconciled", {
    instanceId: options.instanceId,
    count: desired.state.deployments.length,
    partial: desired.state.partial === true,
    networksCreated: report.networksCreated.length,
    networksRemoved: report.networksRemoved.length,
    edgeAttached: report.edgeAttached.length,
    edgeDetached: report.edgeDetached.length,
    orphanProjectsRemoved: report.orphanProjectsRemoved.length,
    errors: report.errors.length,
  });
  return report;
}
