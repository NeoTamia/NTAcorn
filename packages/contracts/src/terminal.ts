import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, IdSchema } from "./common";
import { RuntimeResourceRefSchema } from "./ports";

// Browser terminal (M4-E, NTA-30): an interactive `docker exec` in a container of a resource.
//
//   UI --WebSocket--> API --mTLS (HTTP)--> agent --Engine API--> container
//
// 1. `POST /api/v1/resources/:resourceId/terminal` (capability `terminal`) gives a short signed
//    session: its token is valid TERMINAL_SESSION_TTL_MS, for one connection.
// 2. The UI opens the WebSocket at TERMINAL_WS_PATH and sends `open` with the token first, so the
//    token never appears in a URL or a log. The API checks it, then opens the exec on the agent of
//    the resource's server (the LocalAgent for the local server).
// 3. Input and resizes go up as JSON text frames; output comes down as binary frames, raw bytes.
// 4. The API closes the session after TERMINAL_IDLE_TIMEOUT_MS without input, when the process
//    exits, or when either side goes. Opening and closing are audited (`terminal.opened`,
//    `terminal.closed`); no byte of the session is ever logged.

const strict = { additionalProperties: false } as const;

/** M4-E: a session without input for 15 minutes is closed. */
export const TERMINAL_IDLE_TIMEOUT_MS = 900_000;
/** Time left to open the WebSocket with a session token. */
export const TERMINAL_SESSION_TTL_MS = 60_000;
/** WebSocket of the API, relative to its origin. */
export const TERMINAL_WS_PATH = "/api/v1/terminal";
/** Largest input frame, in characters (a paste). */
export const TERMINAL_MAX_INPUT = 65_536;

export const TERMINAL_DEFAULT_SIZE = { cols: 80, rows: 24 } as const;

export const TerminalSizeSchema = Type.Object(
  { cols: Type.Integer({ minimum: 1, maximum: 1000 }), rows: Type.Integer({ minimum: 1, maximum: 500 }) },
  strict
);
export type TerminalSize = Static<typeof TerminalSizeSchema>;

// API: session.

/** POST /resources/:resourceId/terminal. `service` picks a container of a multi-service resource. */
export const CreateTerminalSessionSchema = Type.Object(
  {
    cols: Type.Optional(TerminalSizeSchema.properties.cols),
    rows: Type.Optional(TerminalSizeSchema.properties.rows),
    service: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" })),
  },
  strict
);
export type CreateTerminalSession = Static<typeof CreateTerminalSessionSchema>;

/** A signed session token: `<payload>.<signature>`, both base64url. */
export const TerminalTokenSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{16,1024}\\.[A-Za-z0-9_-]{43}$" });

export const TerminalSessionSchema = Type.Object(
  {
    sessionId: IdSchema,
    /** Sent once in the `open` frame; single use. */
    token: TerminalTokenSchema,
    /** The token must be used before. */
    expiresAt: DateTimeSchema,
    /** TERMINAL_WS_PATH, on the API origin. */
    path: Type.String({ minLength: 1, maxLength: 256 }),
    idleTimeoutMs: Type.Integer({ minimum: 1 }),
  },
  strict
);
export type TerminalSession = StaticDecode<typeof TerminalSessionSchema>;

// WebSocket frames. Client to API: JSON text. API to client: JSON text for control, binary for output.

export const TerminalClientMessageSchema = Type.Union([
  Type.Object({ type: Type.Literal("open"), token: TerminalTokenSchema, ...TerminalSizeSchema.properties }, strict),
  Type.Object({ type: Type.Literal("input"), data: Type.String({ maxLength: TERMINAL_MAX_INPUT }) }, strict),
  Type.Object({ type: Type.Literal("resize"), ...TerminalSizeSchema.properties }, strict),
]);
export type TerminalClientMessage = Static<typeof TerminalClientMessageSchema>;

/** Why a session ended. */
export const TERMINAL_CLOSE_REASONS = ["exited", "idle", "closed", "expired", "denied", "error"] as const;
export const TerminalCloseReasonSchema = Type.Enum(TERMINAL_CLOSE_REASONS);
export type TerminalCloseReason = Static<typeof TerminalCloseReasonSchema>;

/** WebSocket close codes of each reason (4000-4999 are left to applications by RFC 6455). */
export const TERMINAL_CLOSE_CODES: Readonly<Record<TerminalCloseReason, number>> = {
  exited: 1000,
  closed: 1000,
  idle: 4408,
  expired: 4401,
  denied: 4403,
  error: 4500,
};

export const TerminalServerMessageSchema = Type.Union([
  Type.Object(
    { type: Type.Literal("ready"), sessionId: IdSchema, idleTimeoutMs: Type.Integer({ minimum: 1 }) },
    strict
  ),
  Type.Object(
    {
      type: Type.Literal("closed"),
      reason: TerminalCloseReasonSchema,
      exitCode: Type.Optional(Type.Integer()),
      /** Stable error code of an `error`, `denied` or `expired` close. */
      code: Type.Optional(Type.String({ maxLength: 64 })),
      /** Safe to show (an AcornError message). */
      message: Type.Optional(Type.String({ maxLength: 2000 })),
    },
    strict
  ),
]);
export type TerminalServerMessage = Static<typeof TerminalServerMessageSchema>;

// Agent protocol (spec M2 3.2 style): the exec lives on the agent, reached over mTLS.

/** Routes of apps/agent for terminals, relative to the agent endpoint. */
export const AGENT_TERMINAL_PATHS = {
  sessions: "/v1/terminal/sessions",
  session: "/v1/terminal/sessions/:sessionId",
  output: "/v1/terminal/sessions/:sessionId/output",
  input: "/v1/terminal/sessions/:sessionId/input",
  resize: "/v1/terminal/sessions/:sessionId/resize",
} as const;

/** POST /v1/terminal/sessions: starts the exec in a running container of the resource. */
export const AgentTerminalOpenBodySchema = Type.Object(
  {
    ...RuntimeResourceRefSchema.properties,
    ...TerminalSizeSchema.properties,
    service: CreateTerminalSessionSchema.properties.service,
  },
  strict
);
export type AgentTerminalOpenBody = Static<typeof AgentTerminalOpenBodySchema>;

export const AgentTerminalOpenResultSchema = Type.Object({ sessionId: IdSchema }, strict);
export type AgentTerminalOpenResult = Static<typeof AgentTerminalOpenResultSchema>;

export const AgentTerminalParamsSchema = Type.Object({ sessionId: IdSchema }, strict);

/** POST .../input: bytes for the process, base64. */
export const AgentTerminalInputBodySchema = Type.Object(
  { data: Type.String({ maxLength: 4 * TERMINAL_MAX_INPUT, pattern: "^[A-Za-z0-9+/]*={0,2}$" }) },
  strict
);
export type AgentTerminalInputBody = Static<typeof AgentTerminalInputBodySchema>;

/**
 * GET .../output: server-sent events whose `data` is one of these. The stream ends after `exit`;
 * closing it closes the session.
 */
export const AgentTerminalEventSchema = Type.Union([
  Type.Object({ type: Type.Literal("output"), data: Type.String({ pattern: "^[A-Za-z0-9+/]*={0,2}$" }) }, strict),
  Type.Object({ type: Type.Literal("exit"), exitCode: Type.Optional(Type.Integer()) }, strict),
]);
export type AgentTerminalEvent = Static<typeof AgentTerminalEventSchema>;

// Port (AgentClient.openTerminal).

export interface TerminalOpenOptions {
  size: TerminalSize;
  /** Compose service of the container; default the first running one. */
  service?: string | undefined;
}

/**
 * An interactive process in a container. `output` ends when the process exits or the channel is
 * closed; `exited` then resolves, with the exit code when the runtime knows it.
 */
export interface TerminalChannel {
  readonly output: AsyncIterable<Uint8Array>;
  readonly exited: Promise<{ exitCode?: number | undefined }>;
  write(data: Uint8Array): Promise<void>;
  resize(size: TerminalSize): Promise<void>;
  /** Ends the process side: idempotent. */
  close(): Promise<void>;
}
