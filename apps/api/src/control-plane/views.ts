import type { Deployment, DeploymentDetail, DeploymentRecord } from "@neotamia/ntacorn-contracts";

const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

/** API view of a stored deployment: no snapshot and no worker lease. */
export function toDeployment(record: DeploymentRecord): Deployment {
  return defined({
    id: record.id,
    resourceId: record.resourceId,
    revision: record.revision,
    status: record.status,
    trigger: record.trigger,
    triggeredBy: record.triggeredBy,
    sourceRef: record.sourceRef,
    artifact: record.artifact,
    specHash: record.specHash,
    rollbackOf: record.rollbackOf,
    error: record.error,
    queuedAt: record.queuedAt,
    startedAt: record.startedAt,
    activatedAt: record.activatedAt,
    finishedAt: record.finishedAt,
  });
}

/** Detail view: the frozen effective configuration and DeploymentSpec, still without the lease. */
export function toDeploymentDetail(record: DeploymentRecord): DeploymentDetail {
  return defined({ ...toDeployment(record), effectiveConfig: record.effectiveConfig, spec: record.spec });
}
