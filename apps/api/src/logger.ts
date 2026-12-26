interface LogFields {
  requestId?: string;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
  host?: string;
  port?: number;
  errorType?: string;
  /** Stable AcornError code, never its message. */
  errorCode?: string;
  instanceId?: string;
  deploymentId?: string;
  resourceId?: string;
  environmentId?: string;
  projectId?: string;
  outcome?: string;
  task?: string;
  count?: number;
  concurrency?: number;
  /** Reconcile at start (NTA-82): names derive from ids, counts summarize the report. */
  runtimeProject?: string;
  network?: string;
  reason?: string;
  partial?: boolean;
  networksCreated?: number;
  networksRemoved?: number;
  edgeAttached?: number;
  edgeDetached?: number;
  orphanProjectsRemoved?: number;
  errors?: number;
  /** Servers (M2): ids, statuses and counts only. */
  serverId?: string;
  from?: string;
  missed?: number;
  hosts?: number;
  changed?: number;
  pending?: number;
  /** M3 bus events (NTA-94): GitHub ids, refs and commits, never a webhook payload. */
  provider?: string;
  deliveryId?: string;
  /** `X-GitHub-Event`. */
  gitEvent?: string;
  installationId?: number;
  repoId?: number;
  pendingTriggerId?: string;
  triggerId?: string;
  commitSha?: string;
  ref?: string;
  waitingFor?: string;
  cause?: string;
  pullRequest?: number;
  slug?: string;
  /** Audit and authorization (M4): the action name, the capability. */
  action?: string;
  /** Authentication (M4): ids only, never a token, code, address or password. */
  userId?: string;
  tokenId?: string;
  invitationId?: string;
  /** Backups (lot AD): ids, sizes and counts, never a key, a password or a destination setting. */
  policyId?: string;
  runId?: string;
  trigger?: string;
  sizeBytes?: number;
  removed?: number;
  generated?: boolean;
  /** Notifications (M5, lot AC): the channel id, the NTA-71 event and counts, never a message or a setting. */
  channelId?: string;
  notificationEvent?: string;
  attempt?: number;
  queued?: number;
  suppressed?: number;
  /** Manual certificates and expiry alerts (M5-L): ids and the threshold, never a PEM. */
  domainId?: string;
  certificateId?: string;
  thresholdDays?: number;
}

// Keep fields explicit: request bodies, headers, URLs, variable values and error messages can contain secrets.
export function log(level: "info" | "warn" | "error", event: string, fields: LogFields = {}): void {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    service: "api",
    event,
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.info(line);
}

export type Logger = typeof log;

/** Scalar fields describing an error without its message. */
export function errorFields(error: unknown): { errorType: string; errorCode?: string } {
  const errorType = error instanceof Error ? error.name : "UnknownError";
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z_]+$/.test(code) ? { errorType, errorCode: code } : { errorType };
}
