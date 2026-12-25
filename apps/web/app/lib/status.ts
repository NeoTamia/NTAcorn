import type { CertificateStatus, DeploymentStatus, LifecycleStatus, ResourceStatus } from "@neotamia/ntacorn-contracts";

/** Visual tone of a status. Colour is never the only signal: badges always carry the status text. */
export type Tone = "neutral" | "progress" | "success" | "warning" | "danger";

const DEPLOYMENT_TONES: Record<DeploymentStatus, Tone> = {
  queued: "neutral",
  preparing: "progress",
  building: "progress",
  starting: "progress",
  verifying: "progress",
  active: "success",
  failed: "danger",
  cancelled: "neutral",
  superseded: "neutral",
  stopped: "neutral",
};

const RESOURCE_TONES: Record<ResourceStatus, Tone> = {
  idle: "neutral",
  deploying: "progress",
  running: "success",
  failed: "danger",
  stopped: "neutral",
  deleting: "warning",
};

const CERTIFICATE_TONES: Record<CertificateStatus, Tone> = {
  pending: "warning",
  valid: "success",
  expired: "danger",
  error: "danger",
};

const LIFECYCLE_TONES: Record<LifecycleStatus, Tone> = { active: "success", deleting: "warning" };

export type StatusKind = "deployment" | "resource" | "certificate" | "lifecycle";

export function statusTone(kind: StatusKind, status: string): Tone {
  const table: Record<string, Tone> = {
    deployment: DEPLOYMENT_TONES,
    resource: RESOURCE_TONES,
    certificate: CERTIFICATE_TONES,
    lifecycle: LIFECYCLE_TONES,
  }[kind];
  return table[status] ?? "neutral";
}

/** Statuses during which a deployment still changes, so its views keep refreshing. */
export function isDeploymentLive(status: DeploymentStatus): boolean {
  return status === "queued" || DEPLOYMENT_TONES[status] === "progress";
}
