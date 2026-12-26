import {
  CERTIFICATE_RENEW_BEFORE_DAYS,
  type CertificateStatus,
  type DeploymentStatus,
  type LifecycleStatus,
  type PreviewState,
  type ResourceStatus,
  type ServerStatus,
} from "@neotamia/ntacorn-contracts";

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

/** `pending` waits for the agent to join (spec M2 2.2). */
const SERVER_TONES: Record<ServerStatus, Tone> = {
  pending: "progress",
  online: "success",
  offline: "danger",
  removing: "warning",
};

/** A fork's pull request waits for an administrator (I34): the only state that needs someone. */
const PREVIEW_TONES: Record<PreviewState, Tone> = {
  awaiting_approval: "warning",
  waiting_ci: "progress",
  deploying: "progress",
  active: "success",
  deleting: "warning",
};

export type StatusKind = "deployment" | "resource" | "certificate" | "lifecycle" | "server" | "preview";

export function statusTone(kind: StatusKind, status: string): Tone {
  const table: Record<string, Tone> = {
    deployment: DEPLOYMENT_TONES,
    resource: RESOURCE_TONES,
    certificate: CERTIFICATE_TONES,
    lifecycle: LIFECYCLE_TONES,
    server: SERVER_TONES,
    preview: PREVIEW_TONES,
  }[kind];
  return table[status] ?? "neutral";
}

/** Statuses during which a deployment still changes, so its views keep refreshing. */
export function isDeploymentLive(status: DeploymentStatus): boolean {
  return status === "queued" || DEPLOYMENT_TONES[status] === "progress";
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * Tone of a certificate expiry: a warning once it is due for renewal (the control plane renews agent
 * certificates within CERTIFICATE_RENEW_BEFORE_DAYS), danger once expired.
 */
export function expiryTone(expiresAt: Date, now: Date = new Date()): Tone {
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) return "danger";
  return left <= CERTIFICATE_RENEW_BEFORE_DAYS * DAY_MS ? "warning" : "neutral";
}
