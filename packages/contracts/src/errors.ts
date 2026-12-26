import { Type, type Static } from "typebox";

// Stable error codes (spec 3.9), shared by API problem documents and deployments.error.code.

export const ERROR_CODES = [
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "PROJECT_NOT_FOUND",
  "ENVIRONMENT_NOT_FOUND",
  "RESOURCE_NOT_FOUND",
  "DEPLOYMENT_NOT_FOUND",
  "DOMAIN_NOT_FOUND",
  "SLUG_TAKEN",
  "DOMAIN_TAKEN",
  "PRIMARY_DOMAIN_CONFLICT",
  "REDIRECT_INVALID",
  "INVALID_PAAS_CONFIG",
  "CONFIG_CONFLICT",
  "UNSUPPORTED_RESOURCE_TYPE",
  "UNSUPPORTED_BUILD_TYPE",
  "UNSUPPORTED",
  "SPEC_VERSION_CONFLICT",
  "DEPLOYMENT_NOT_CANCELLABLE",
  "DEPLOYMENT_STATE_CONFLICT",
  "SOURCE_FETCH_FAILED",
  "BUILD_FAILED",
  "IMAGE_PULL_FAILED",
  "RUNTIME_UNAVAILABLE",
  "RUNTIME_APPLY_FAILED",
  "NETWORK_OPERATION_FAILED",
  "EDGE_UNAVAILABLE",
  "EDGE_LABEL_CONFLICT",
  "HEALTHCHECK_FAILED",
  "INTERRUPTED",
  "CANCELLED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_IMPLEMENTED",
  "INTERNAL_ERROR",
  // M2 (spec M2 3.4): agents and servers.
  "AGENT_UNREACHABLE",
  "AGENT_REJECTED",
  "JOIN_TOKEN_INVALID",
  "SERVER_IN_USE",
  "SERVER_NOT_FOUND",
  "ENVIRONMENT_HAS_DEPLOYMENTS",
  "NETWORK_SCOPE_SPANS_SERVERS",
  "OPERATION_NOT_FOUND",
  // M3 (spec M3 3): Git integration and previews.
  "WEBHOOK_SIGNATURE_INVALID",
  "GIT_APP_NOT_CONFIGURED",
  "REPOSITORY_NOT_ACCESSIBLE",
  "GIT_INSTALLATION_NOT_ALLOWED",
  "GIT_PROVIDER_UNAVAILABLE",
  "PREVIEW_LIMIT_REACHED",
  "PREVIEW_FORK_NOT_APPROVED",
  "TRIGGER_PATTERN_INVALID",
  // M4 (spec M4 3): authentication and authorization.
  "UNAUTHENTICATED",
  "REGISTRATION_DISABLED",
  "INVITATION_INVALID",
  "TWO_FACTOR_REQUIRED",
  "TOKEN_EXPIRED",
  "RATE_LIMITED",
  // M4-E: browser terminal.
  "RESOURCE_NOT_RUNNING",
  // M5 (spec M5 2): secrets, backups, certificates and notifications.
  "SECRET_PROVIDER_UNAVAILABLE",
  "SECRET_NOT_FOUND",
  "BACKUP_FAILED",
  "RESTORE_FAILED",
  "CERTIFICATE_INVALID",
  "NOTIFICATION_FAILED",
] as const;
export const ErrorCodeSchema = Type.Enum(ERROR_CODES);
export type ErrorCode = Static<typeof ErrorCodeSchema>;

/** Title and HTTP status of each code, for RFC 9457 problems. Pipeline-only codes map to 500. */
export const ERROR_DETAILS: Readonly<Record<ErrorCode, { title: string; status: number }>> = {
  VALIDATION_ERROR: { title: "Invalid request", status: 422 },
  NOT_FOUND: { title: "Not found", status: 404 },
  PROJECT_NOT_FOUND: { title: "Project not found", status: 404 },
  ENVIRONMENT_NOT_FOUND: { title: "Environment not found", status: 404 },
  RESOURCE_NOT_FOUND: { title: "Resource not found", status: 404 },
  DEPLOYMENT_NOT_FOUND: { title: "Deployment not found", status: 404 },
  DOMAIN_NOT_FOUND: { title: "Domain not found", status: 404 },
  SLUG_TAKEN: { title: "Slug already used", status: 409 },
  DOMAIN_TAKEN: { title: "Domain already attached", status: 409 },
  PRIMARY_DOMAIN_CONFLICT: { title: "Another domain is primary", status: 409 },
  REDIRECT_INVALID: { title: "Invalid redirect", status: 422 },
  INVALID_PAAS_CONFIG: { title: "Invalid paas.yaml", status: 422 },
  CONFIG_CONFLICT: { title: "Conflicting configuration", status: 409 },
  UNSUPPORTED_RESOURCE_TYPE: { title: "Resource type not supported yet", status: 422 },
  UNSUPPORTED_BUILD_TYPE: { title: "Build type not supported yet", status: 422 },
  UNSUPPORTED: { title: "Not supported yet", status: 422 },
  SPEC_VERSION_CONFLICT: { title: "Resource changed since it was read", status: 412 },
  DEPLOYMENT_NOT_CANCELLABLE: { title: "Deployment can no longer be cancelled", status: 409 },
  DEPLOYMENT_STATE_CONFLICT: { title: "Deployment changed state concurrently", status: 409 },
  SOURCE_FETCH_FAILED: { title: "Source fetch failed", status: 500 },
  BUILD_FAILED: { title: "Build failed", status: 500 },
  IMAGE_PULL_FAILED: { title: "Image pull failed", status: 500 },
  RUNTIME_UNAVAILABLE: { title: "Runtime unavailable", status: 503 },
  RUNTIME_APPLY_FAILED: { title: "Runtime apply failed", status: 500 },
  NETWORK_OPERATION_FAILED: { title: "Network operation failed", status: 500 },
  EDGE_UNAVAILABLE: { title: "Edge unavailable", status: 503 },
  EDGE_LABEL_CONFLICT: { title: "Label conflicts with generated edge routing", status: 422 },
  HEALTHCHECK_FAILED: { title: "Health check failed", status: 500 },
  INTERRUPTED: { title: "Deployment interrupted", status: 500 },
  CANCELLED: { title: "Deployment cancelled", status: 409 },
  UNAUTHORIZED: { title: "Authentication required", status: 401 },
  FORBIDDEN: { title: "Forbidden", status: 403 },
  NOT_IMPLEMENTED: { title: "Not implemented yet", status: 501 },
  INTERNAL_ERROR: { title: "Internal server error", status: 500 },
  AGENT_UNREACHABLE: { title: "Agent unreachable", status: 503 },
  /** The agent refused the call, or TLS or the pinned fingerprint did not match. */
  AGENT_REJECTED: { title: "Agent rejected the request", status: 502 },
  /** Expired, already used or unknown: the three cases are not told apart (I22). */
  JOIN_TOKEN_INVALID: { title: "Invalid join token", status: 401 },
  SERVER_IN_USE: { title: "Server still hosts environments", status: 409 },
  SERVER_NOT_FOUND: { title: "Server not found", status: 404 },
  ENVIRONMENT_HAS_DEPLOYMENTS: { title: "Environment has active or running deployments", status: 409 },
  NETWORK_SCOPE_SPANS_SERVERS: { title: "Project network spans several servers", status: 409 },
  OPERATION_NOT_FOUND: { title: "Operation not found", status: 404 },
  /** Missing or wrong HMAC signature of a webhook (I31). */
  WEBHOOK_SIGNATURE_INVALID: { title: "Invalid webhook signature", status: 401 },
  GIT_APP_NOT_CONFIGURED: { title: "No Git App is configured", status: 409 },
  /** No installation of the App gives access to the repository, or it was revoked. */
  REPOSITORY_NOT_ACCESSIBLE: { title: "Repository not accessible", status: 403 },
  /** Lot J7 (M13): the project may not link repositories of this installation; owners and admins allow it. */
  GIT_INSTALLATION_NOT_ALLOWED: { title: "Installation not allowed for this project", status: 403 },
  GIT_PROVIDER_UNAVAILABLE: { title: "Git provider unavailable", status: 503 },
  PREVIEW_LIMIT_REACHED: { title: "Too many preview environments", status: 409 },
  /** A pull request from a fork waits for `acorn preview approve` (I34). */
  PREVIEW_FORK_NOT_APPROVED: { title: "Preview of a fork not approved", status: 403 },
  TRIGGER_PATTERN_INVALID: { title: "Invalid trigger pattern", status: 422 },
  /** No valid session, API token or administrator token. M4 code; UNAUTHORIZED stays for M1 clients. */
  UNAUTHENTICATED: { title: "Authentication required", status: 401 },
  REGISTRATION_DISABLED: { title: "Registration is disabled", status: 403 },
  /** Unknown, expired, revoked or already accepted: the cases are not told apart. */
  INVITATION_INVALID: { title: "Invalid invitation", status: 410 },
  /** The password was right; the second factor (TOTP or passkey) is still due, or must be enabled. */
  TWO_FACTOR_REQUIRED: { title: "Second factor required", status: 401 },
  /** An expired session, API token or device code. */
  TOKEN_EXPIRED: { title: "Token expired", status: 401 },
  /** Too many attempts on a public authentication route (bootstrap, device flow); `retryAfter` in seconds. */
  RATE_LIMITED: { title: "Too many requests", status: 429 },
  /** No running container of the resource to open a terminal in. */
  RESOURCE_NOT_RUNNING: { title: "Resource not running", status: 409 },
  /** The provider did not answer, refused the credentials or timed out. Retryable. */
  SECRET_PROVIDER_UNAVAILABLE: { title: "Secret provider unavailable", status: 503 },
  /** The provider answered but holds no secret for the reference (or no such version). */
  SECRET_NOT_FOUND: { title: "Secret not found", status: 422 },
  BACKUP_FAILED: { title: "Backup failed", status: 500 },
  RESTORE_FAILED: { title: "Restore failed", status: 500 },
  /** A PEM that does not parse, a key that does not match, a host not covered or a date out of range. */
  CERTIFICATE_INVALID: { title: "Invalid certificate", status: 422 },
  /** The channel (Apprise, Pushover) refused or did not answer. */
  NOTIFICATION_FAILED: { title: "Notification failed", status: 502 },
};

/** Error carrying a stable code, thrown by ports and caught by the pipeline. */
export class AcornError extends Error {
  override readonly name = "AcornError";
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, string | number | boolean>
  ) {
    super(message);
  }
}
