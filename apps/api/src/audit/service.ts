import {
  auditActor,
  type AuditAction,
  type AuditEventInput,
  type AuditEventList,
  type AuditOutcome,
  type AuditQuery,
  type AuditTarget,
  type Principal,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";
import { errorFields } from "../logger";

// The audit log (spec M4 2, 4.3, lot V): authentication and the sensitive actions, every 403 too.
// The guard of routes/v1.ts records the route actions; lot U records the sign-in events through
// `auth(...)`. A failed record is logged and never fails the request.

/** What Elysia's `server` offers to find the client address. */
export interface ClientAddress {
  requestIP(request: Request): { address: string } | null;
}

/** Where a request came from, for the audit event. */
export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

/**
 * The socket address and the user agent of a request. `X-Forwarded-For` is not read: without a
 * trusted proxy setting any client could write it.
 */
export function requestMeta(request: Request, server?: ClientAddress | null): RequestMeta {
  const ip = server?.requestIP(request)?.address;
  const userAgent = request.headers.get("user-agent") ?? undefined;
  return { ...(ip ? { ip } : {}), ...(userAgent ? { userAgent } : {}) };
}

// `data` is for scalars that explain the event (a route, a status, an id). These keys and values
// never belong there; they are dropped even if a caller passes them by mistake.
const SECRET_KEY = /secret|password|passphrase|credential|private.?key|cookie|authorization|^(token|value|values)$/i;
const SECRET_VALUE = /^(acorn_pat_|bearer\s)|-----BEGIN /i;

/** The data of an event without anything that may be a secret. */
export function scrubAuditData(data: AuditEventInput["data"]): AuditEventInput["data"] {
  if (!data) return undefined;
  const kept = Object.entries(data).filter(
    ([key, value]) => !SECRET_KEY.test(key) && !(typeof value === "string" && SECRET_VALUE.test(value))
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** An authentication event, as lot U reports it (see `auth`). */
export interface AuthAuditEvent {
  /** `auth.login`, `auth.login_failed`, `auth.logout`, `auth.two_factor_enabled`... (AUDIT_ACTIONS). */
  action: AuditAction;
  outcome: AuditOutcome;
  /** The request, for the client address and user agent. */
  request?: Request | undefined;
  server?: ClientAddress | null | undefined;
  /** Who acted, once known; absent (anonymous) for a failed sign-in. */
  principal?: Principal | null | undefined;
  /** The user or token concerned, such as `{ type: "User", id }`. */
  target?: AuditTarget | undefined;
  /** Scalars only: the provider, the method. Never a password, token or code. */
  data?: AuditEventInput["data"];
}

export function createAuditService(dependencies: Pick<ControlPlaneDependencies, "repositories" | "log">) {
  const { repositories, log } = dependencies;

  const pending = new Set<Promise<void>>();

  async function store(event: AuditEventInput): Promise<void> {
    const data = scrubAuditData(event.data);
    const { data: _ignored, ...rest } = event;
    try {
      await repositories.auditEvents.record({ ...rest, ...(data ? { data } : {}) });
    } catch (error) {
      log("error", "audit.record_failed", { action: event.action, ...errorFields(error) });
    }
  }

  /** Stores an event; logs and swallows a failure, so the audit never breaks the action. */
  function record(event: AuditEventInput): Promise<void> {
    const promise = store(event).finally(() => pending.delete(promise));
    pending.add(promise);
    return promise;
  }

  return {
    record,
    /** Resolves once the events being recorded are stored (tests, shutdown). */
    async idle(): Promise<void> {
      // oxlint-disable-next-line no-await-in-loop -- a record may start while others settle
      while (pending.size > 0) await Promise.allSettled(pending);
    },
    /** GET /audit: most recent first, paged by event id. The guard allows `read AuditEvent` only. */
    list: (_principal: Principal, query: AuditQuery): Promise<AuditEventList> => repositories.auditEvents.list(query),
    /**
     * The audit hook of the authentication (lot U): sign-in and sign-out, failed sign-ins, second
     * factors and passkeys. Never throws.
     */
    auth(event: AuthAuditEvent): Promise<void> {
      return record({
        actor: auditActor(event.principal),
        action: event.action,
        outcome: event.outcome,
        ...(event.target ? { target: event.target } : {}),
        ...(event.request ? requestMeta(event.request, event.server) : {}),
        ...(event.data ? { data: event.data } : {}),
      });
    },
  };
}

export type AuditService = ReturnType<typeof createAuditService>;
