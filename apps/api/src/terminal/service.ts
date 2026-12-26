import {
  AcornError,
  TERMINAL_CLOSE_CODES,
  TERMINAL_DEFAULT_SIZE,
  TERMINAL_IDLE_TIMEOUT_MS,
  TERMINAL_SESSION_TTL_MS,
  TERMINAL_WS_PATH,
  TerminalClientMessageSchema,
  auditActor,
  parseWith,
  type AgentRegistry,
  type AuditActor,
  type AuditLog,
  type Authorizer,
  type AuthzSubject,
  type CreateTerminalSession,
  type Principal,
  type RuntimeResourceRef,
  type TerminalChannel,
  type TerminalCloseReason,
  type TerminalServerMessage,
  type TerminalSession,
  type TerminalSize,
} from "@neotamia/ntacorn-contracts";
import type { Lookups } from "../control-plane/types";
import type { Logger } from "../logger";
import { createTerminalTokenSigner, type TerminalTokenSigner } from "./token";

// Browser terminal of the control plane (M4-E). `createSession` checks the `terminal` capability on
// the resource and keeps a pending session for TERMINAL_SESSION_TTL_MS behind a signed token;
// `connect` relays one WebSocket: it waits for the `open` frame with that token (single use), opens
// the exec on the agent of the resource's server, then copies input, resizes and output until the
// process exits, the browser goes, or TERMINAL_IDLE_TIMEOUT_MS pass without input. The guard of
// routes/v1.ts audits `terminal.opened` when it issues the session; this service records
// `terminal.closed`. What goes through the session is never logged nor recorded.

export interface TerminalOptions {
  /** Without input for this long, a session closes. Default TERMINAL_IDLE_TIMEOUT_MS (15 min). */
  idleTimeoutMs?: number | undefined;
  /** How long a session token stays valid. Default TERMINAL_SESSION_TTL_MS. */
  sessionTtlMs?: number | undefined;
  /**
   * The CASL authorizer (lot V's, as the guard uses it). Absent: only the static administrator
   * token (`admin`, treated as an owner) may open a terminal.
   */
  authorizer?: Authorizer | undefined;
  /**
   * Where `terminal.closed` goes: lot V's audit service. Default `repositories.auditEvents`. A
   * failed record is logged and never ends the session.
   */
  audit?: AuditLog | undefined;
  /** Signing key of the session tokens. Default 32 random bytes per process. */
  signer?: TerminalTokenSigner | undefined;
}

export interface TerminalServiceDependencies {
  agents: AgentRegistry;
  log: Logger;
  /** The default audit log: `repositories.auditEvents` (lot V). */
  repositories?: { auditEvents: AuditLog } | undefined;
  terminal?: TerminalOptions | undefined;
}

/** Where a request came from, for the audit log. */
export interface RequestOrigin {
  ip?: string | undefined;
  userAgent?: string | undefined;
}

/** The WebSocket side of a connection, as the route adapts it. */
export interface TerminalSink {
  text(message: TerminalServerMessage): void;
  binary(data: Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface TerminalConnection {
  /** A frame from the browser: JSON text (or the object Elysia already parsed). */
  message(frame: unknown): void;
  /** The browser went away. */
  closed(): void;
}

interface PendingSession {
  sessionId: string;
  actor: AuditActor;
  origin: RequestOrigin;
  resourceId: string;
  environmentId: string;
  serverId: string | undefined;
  ref: RuntimeResourceRef;
  size: TerminalSize;
  service: string | undefined;
  expiresAt: number;
}

/** Time to send the `open` frame once connected. */
const OPEN_TIMEOUT_MS = 10_000;
const encoder = new TextEncoder();

/** The static administrator token is an owner (M4-C); everyone else waits for V's authorizer. */
const adminOnly: Authorizer = {
  can: principal => principal.kind === "admin",
  assert(principal, action) {
    if (principal.kind !== "admin") throw new AcornError("FORBIDDEN", `Not allowed to ${action} Resource`);
  },
};

function closeMessage(reason: TerminalCloseReason, error?: unknown, exitCode?: number): TerminalServerMessage {
  const code = error instanceof AcornError ? error.code : error === undefined ? undefined : "INTERNAL_ERROR";
  // AcornError messages are safe to show by contract; anything else stays generic.
  const message = error instanceof AcornError ? error.message : error === undefined ? undefined : "The terminal failed";
  return {
    type: "closed",
    reason,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

export function createTerminalService(dependencies: TerminalServiceDependencies, find: Lookups) {
  const { agents, log } = dependencies;
  const options = dependencies.terminal ?? {};
  const idleTimeoutMs = options.idleTimeoutMs ?? TERMINAL_IDLE_TIMEOUT_MS;
  const sessionTtlMs = options.sessionTtlMs ?? TERMINAL_SESSION_TTL_MS;
  const authorizer = options.authorizer ?? adminOnly;
  const signer = options.signer ?? createTerminalTokenSigner();
  const auditLog = options.audit ?? dependencies.repositories?.auditEvents;
  const pending = new Map<string, PendingSession>();

  async function audit(
    session: PendingSession,
    action: "terminal.closed",
    data: Record<string, string | number | boolean>
  ): Promise<void> {
    if (!auditLog) return;
    try {
      await auditLog.record({
        actor: session.actor,
        action,
        target: { type: "Resource", id: session.resourceId },
        outcome: "success",
        ...(session.origin.ip ? { ip: session.origin.ip } : {}),
        ...(session.origin.userAgent ? { userAgent: session.origin.userAgent.slice(0, 512) } : {}),
        data: { sessionId: session.sessionId, ...data },
      });
    } catch (error) {
      log("warn", "terminal.audit_failed", {
        resourceId: session.resourceId,
        reason: action,
        errorType: error instanceof Error ? error.name : "UnknownError",
        ...(error instanceof AcornError ? { errorCode: error.code } : {}),
      });
    }
  }

  function sweep(now: number): void {
    for (const [sessionId, session] of pending) if (session.expiresAt <= now) pending.delete(sessionId);
  }

  return {
    idleTimeoutMs,

    /** POST /resources/:resourceId/terminal: authorizes, then hands out a single-use token. */
    async createSession(
      principal: Principal,
      resourceId: string,
      body: CreateTerminalSession,
      origin: RequestOrigin = {}
    ): Promise<TerminalSession> {
      const resource = await find.resource(resourceId);
      const { environment, project } = await find.lineage(resource);
      const subject: AuthzSubject = {
        type: "Resource",
        id: resource.id,
        project: { id: project.id },
        environment: {
          id: environment.id,
          kind: environment.kind,
          ...(environment.serverId ? { serverId: environment.serverId } : {}),
        },
      };
      authorizer.assert(principal, "terminal", subject);
      if (resource.status === "deleting") throw new AcornError("CONFIG_CONFLICT", "The resource is being deleted");
      // Fails now when the server is offline (AGENT_UNREACHABLE) or its agent opens no terminal.
      const agent = await agents.forEnvironment(environment.id);
      if (!agent.openTerminal)
        throw new AcornError("NOT_IMPLEMENTED", "The agent of this server cannot open a terminal");

      const now = Date.now();
      sweep(now);
      const sessionId = Bun.randomUUIDv7();
      const expiresAt = now + sessionTtlMs;
      pending.set(sessionId, {
        sessionId,
        actor: auditActor(principal),
        origin,
        resourceId: resource.id,
        environmentId: environment.id,
        serverId: environment.serverId,
        ref: await find.runtimeRef(resource),
        size: { cols: body.cols ?? TERMINAL_DEFAULT_SIZE.cols, rows: body.rows ?? TERMINAL_DEFAULT_SIZE.rows },
        service: body.service,
        expiresAt,
      });
      return {
        sessionId,
        token: signer.sign({ sid: sessionId, exp: expiresAt }),
        expiresAt: new Date(expiresAt),
        path: TERMINAL_WS_PATH,
        idleTimeoutMs,
      };
    },

    /** One WebSocket: nothing happens until the `open` frame brings a valid token. */
    connect(sink: TerminalSink): TerminalConnection {
      let state: "waiting" | "opening" | "open" | "closed" = "waiting";
      let session: PendingSession | undefined;
      let channel: TerminalChannel | undefined;
      let idle: ReturnType<typeof setTimeout> | undefined;
      let startedAt = 0;
      const waiting = setTimeout(() => finish("expired"), OPEN_TIMEOUT_MS);

      function finish(reason: TerminalCloseReason, error?: unknown, exitCode?: number): void {
        if (state === "closed") return;
        const wasOpen = state === "open";
        state = "closed";
        clearTimeout(waiting);
        clearTimeout(idle);
        try {
          sink.text(closeMessage(reason, error, exitCode));
          sink.close(TERMINAL_CLOSE_CODES[reason], reason);
        } catch {
          // The browser is already gone.
        }
        void channel?.close().catch(() => undefined);
        if (session && wasOpen) {
          log("info", "terminal.closed", {
            resourceId: session.resourceId,
            reason,
            durationMs: Math.round(performance.now() - startedAt),
          });
          void audit(session, "terminal.closed", {
            reason,
            durationMs: Math.round(performance.now() - startedAt),
            ...(exitCode === undefined ? {} : { exitCode }),
          });
        }
      }

      function touch(): void {
        clearTimeout(idle);
        idle = setTimeout(() => finish("idle"), idleTimeoutMs);
      }

      async function open(token: string, size: TerminalSize): Promise<void> {
        const claims = signer.verify(token);
        const found = claims ? pending.get(claims.sid) : undefined;
        if (!claims || !found || found.expiresAt <= Date.now()) {
          if (claims) pending.delete(claims.sid);
          return finish("expired", new AcornError("UNAUTHORIZED", "The terminal session is invalid or expired"));
        }
        pending.delete(claims.sid);
        session = found;
        state = "opening";
        clearTimeout(waiting);
        try {
          const agent = await agents.forEnvironment(found.environmentId);
          if (!agent.openTerminal)
            throw new AcornError("NOT_IMPLEMENTED", "The agent of this server cannot open a terminal");
          const opened = await agent.openTerminal(found.ref, { size, service: found.service });
          // The browser may have gone while the exec was starting.
          if ((state as string) === "closed") {
            await opened.close().catch(() => undefined);
            return;
          }
          channel = opened;
        } catch (error) {
          log("warn", "terminal.open_failed", {
            resourceId: found.resourceId,
            errorType: error instanceof Error ? error.name : "UnknownError",
            ...(error instanceof AcornError ? { errorCode: error.code } : {}),
          });
          return finish("error", error);
        }
        state = "open";
        startedAt = performance.now();
        touch();
        // `terminal.opened` is audited by the guard when the session is issued (authz/routes.ts).
        log("info", "terminal.opened", { resourceId: found.resourceId, serverId: found.serverId });
        sink.text({ type: "ready", sessionId: found.sessionId, idleTimeoutMs });
        const live = channel;
        void (async () => {
          try {
            for await (const chunk of live.output) {
              if (state !== "open") break;
              sink.binary(chunk);
            }
          } catch (error) {
            return finish("error", error);
          }
          if (state !== "open") return;
          const { exitCode } = await live.exited;
          finish("exited", undefined, exitCode);
        })();
      }

      return {
        message(frame) {
          if (state === "closed") return;
          let value = frame;
          if (typeof frame === "string") {
            try {
              value = JSON.parse(frame);
            } catch {
              value = undefined;
            }
          }
          const parsed = parseWith(TerminalClientMessageSchema, undefined, value);
          if (!parsed.ok) return finish("error", new AcornError("VALIDATION_ERROR", "Invalid terminal frame"));
          const message = parsed.value;
          if (message.type === "open") {
            if (state !== "waiting")
              return finish("error", new AcornError("VALIDATION_ERROR", "The session is already open"));
            void open(message.token, { cols: message.cols, rows: message.rows });
            return;
          }
          // Input before the exec is ready is dropped; the browser waits for `ready`.
          if (state !== "open" || !channel) return;
          touch();
          const work =
            message.type === "input"
              ? channel.write(encoder.encode(message.data))
              : channel.resize({ cols: message.cols, rows: message.rows });
          work.catch(error => finish("error", error));
        },
        closed() {
          finish("closed");
        },
      };
    },
  };
}

export type TerminalService = ReturnType<typeof createTerminalService>;
