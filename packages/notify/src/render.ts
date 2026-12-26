import type {
  DeploymentStatus,
  EnvironmentKind,
  ErrorCode,
  Notification,
  NotificationEvent,
  NotificationFilter,
} from "@neotamia/ntacorn-contracts";

// What a notification says (NTA-71) and whom it concerns. The API's bus subscriber gathers the
// facts of an event (names of the project, environment and resource, the deployment, the server...)
// into a NotificationSubject; `renderNotification` turns it into the message every channel gets and
// `matchesFilter` decides whether a rule's filter takes it. Both are pure, so they are unit tested.

export interface NotificationSubject {
  event: NotificationEvent;
  /** When the event happened. */
  at: Date;
  project?: { id: string; slug: string } | undefined;
  environment?: { id: string; slug: string; kind: EnvironmentKind } | undefined;
  resource?: { id: string; slug: string } | undefined;
  deployment?:
    { id: string; revision: number; status: DeploymentStatus; errorCode?: ErrorCode | undefined } | undefined;
  preview?: { pullRequest: number } | undefined;
  server?: { id: string; slug: string } | undefined;
  backup?: { policyId: string; runId: string; errorCode: ErrorCode } | undefined;
  certificate?: { host: string; notAfter: string; daysLeft: number } | undefined;
  /** Where the notification leads: the application, the preview... Absent without a domain. */
  url?: string | undefined;
}

/** `shop/production/web`: the path of what the event is about, as far as it is known. */
function pathOf(subject: NotificationSubject): string {
  return [subject.project?.slug, subject.environment?.slug, subject.resource?.slug].filter(Boolean).join("/");
}

/**
 * The burst guard's key (M5-H): two notifications are identical when they share it. A failure keys
 * on the resource and its error code, not the revision, so a deployment that fails again and again
 * notifies once per window; a start or a success keys on its deployment, so each one is told once.
 */
export function dedupKeyOf(subject: NotificationSubject): string {
  const { event } = subject;
  switch (event) {
    case "deployment.failed":
      return `${event}:${subject.resource?.id}:${subject.deployment?.errorCode ?? "unknown"}`;
    case "deployment.started":
    case "deployment.succeeded":
      return `${event}:${subject.deployment?.id}`;
    case "preview.ready":
      return `${event}:${subject.environment?.id}`;
    case "backup.failed":
      return `${event}:${subject.backup?.policyId}:${subject.backup?.errorCode}`;
    case "agent.disconnected":
      return `${event}:${subject.server?.id}`;
    case "certificate.expiring":
      return `${event}:${subject.certificate?.host}:${subject.certificate?.daysLeft}`;
  }
}

interface Rendered {
  title: string;
  body: string;
  severity: Notification["severity"];
}

function render(subject: NotificationSubject): Rendered {
  const path = pathOf(subject);
  const revision = subject.deployment ? ` revision ${subject.deployment.revision}` : "";
  switch (subject.event) {
    case "deployment.started":
      return { title: `Deploying ${path}`, body: `Deployment${revision} of ${path} started.`, severity: "info" };
    case "deployment.succeeded":
      return {
        title: `Deployed ${path}`,
        body: `Deployment${revision} of ${path} is live.`,
        severity: "success",
      };
    case "deployment.failed":
      return {
        title: `Deployment failed: ${path}`,
        body: `Deployment${revision} of ${path} failed (${subject.deployment?.errorCode ?? "unknown error"}).`,
        severity: "failure",
      };
    case "preview.ready":
      return {
        title: `Preview ready: ${subject.project?.slug ?? "project"} #${subject.preview?.pullRequest ?? "?"}`,
        body: `The preview of pull request #${subject.preview?.pullRequest ?? "?"} (${path}) is ready.`,
        severity: "success",
      };
    case "backup.failed":
      return {
        title: `Backup failed: ${path}`,
        body: `A backup of ${path} failed (${subject.backup?.errorCode ?? "unknown error"}).`,
        severity: "failure",
      };
    case "agent.disconnected":
      return {
        title: `Server offline: ${subject.server?.slug ?? "unknown"}`,
        body: `The agent of server ${subject.server?.slug ?? "unknown"} stopped answering its heartbeat.`,
        severity: "failure",
      };
    case "certificate.expiring": {
      const days = subject.certificate?.daysLeft ?? 0;
      const host = subject.certificate?.host ?? "unknown host";
      return {
        title: `Certificate expiring: ${host}`,
        body:
          `The certificate of ${host}${path ? ` (${path})` : ""} expires ` +
          `${days === 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`}` +
          `${subject.certificate ? `, on ${subject.certificate.notAfter}` : ""}.`,
        severity: days <= 7 ? "failure" : "warning",
      };
    }
  }
}

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

/** Ids and scalars of the subject, for the `data` of the notification (never a secret). */
function dataOf(subject: NotificationSubject): NonNullable<Notification["data"]> {
  const entries: [string, string | number | undefined][] = [
    ["projectId", subject.project?.id],
    ["environmentId", subject.environment?.id],
    ["resourceId", subject.resource?.id],
    ["deploymentId", subject.deployment?.id],
    ["revision", subject.deployment?.revision],
    ["errorCode", subject.deployment?.errorCode ?? subject.backup?.errorCode],
    ["pullRequest", subject.preview?.pullRequest],
    ["serverId", subject.server?.id],
    ["backupRunId", subject.backup?.runId],
    ["host", subject.certificate?.host],
    ["daysLeft", subject.certificate?.daysLeft],
  ];
  return Object.fromEntries(entries.filter((entry): entry is [string, string | number] => entry[1] !== undefined));
}

/** The message of an event, as every channel sends it. */
export function renderNotification(subject: NotificationSubject): Notification {
  const { title, body, severity } = render(subject);
  return {
    event: subject.event,
    title: clip(title, 250),
    body: clip(body, 4000),
    severity,
    ...(subject.url ? { url: subject.url } : {}),
    dedupKey: clip(dedupKeyOf(subject), 512),
    at: subject.at.toISOString(),
    data: dataOf(subject),
  };
}

/**
 * Whether a rule's filter takes the subject: every field given must match, absent ones match
 * everything. A field applies only to the events that carry it: `statuses` to the deployment
 * events, the environment and resource fields to the events of an environment or a resource. A
 * server going offline carries neither, so only the events listed by a rule select it.
 */
export function matchesFilter(filter: NotificationFilter, subject: NotificationSubject): boolean {
  const { environment, resource, deployment } = subject;
  if (environment) {
    if (filter.environmentKinds && !filter.environmentKinds.includes(environment.kind)) return false;
    if (filter.environmentIds && !filter.environmentIds.includes(environment.id)) return false;
  }
  if (resource && filter.resourceIds && !filter.resourceIds.includes(resource.id)) return false;
  if (deployment && filter.statuses && !filter.statuses.includes(deployment.status)) return false;
  return true;
}
