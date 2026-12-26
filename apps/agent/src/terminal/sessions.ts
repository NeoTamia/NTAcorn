import {
  AcornError,
  TERMINAL_IDLE_TIMEOUT_MS,
  type AgentTerminalEvent,
  type AgentTerminalOpenBody,
  type AgentTerminalOpenResult,
  type TerminalChannel,
  type TerminalSize,
} from "@neotamia/ntacorn-contracts";
import type { OpenTerminal } from "@neotamia/ntacorn-runtime-docker";
import type { Logger } from "../logger";
import { sseResponse, type SseMessage } from "../sse";

// Terminal sessions of the agent (M4-E): an exec opened by the control plane, read through one
// server-sent event stream and written by short calls. The control plane closes a session after
// its idle timeout; the agent applies the same timeout on its side, closes a session whose stream
// never attached or went away, and closes every session when it stops. Nothing of what goes
// through a session is logged.

/** A session must be read within this delay after it opened. */
const ATTACH_TIMEOUT_MS = 30_000;

export interface TerminalSessionsOptions {
  open: OpenTerminal;
  instanceId: string;
  serverId: string;
  /** Without input for this long, a session closes. Default TERMINAL_IDLE_TIMEOUT_MS. */
  idleTimeoutMs?: number | undefined;
  log: Logger;
}

export interface TerminalSessions {
  open(body: AgentTerminalOpenBody): Promise<AgentTerminalOpenResult>;
  /** SSE of AgentTerminalEvent until the process exits; closing the stream closes the session. */
  output(sessionId: string, signal: AbortSignal): Response;
  input(sessionId: string, base64: string): Promise<void>;
  resize(sessionId: string, size: TerminalSize): Promise<void>;
  close(sessionId: string): Promise<void>;
  closeAll(): Promise<void>;
}

interface Session {
  channel: TerminalChannel;
  resourceId: string;
  startedAt: number;
  attached: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const notFound = () => new AcornError("NOT_FOUND", "Terminal session not found");

export function createTerminalSessions(options: TerminalSessionsOptions): TerminalSessions {
  const idleTimeoutMs = options.idleTimeoutMs ?? TERMINAL_IDLE_TIMEOUT_MS;
  const sessions = new Map<string, Session>();

  function sessionOf(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (!session) throw notFound();
    return session;
  }

  async function close(sessionId: string, reason: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    clearTimeout(session.timer);
    await session.channel.close().catch(() => undefined);
    options.log("info", "terminal.closed", {
      resourceId: session.resourceId,
      reason,
      durationMs: Math.round(performance.now() - session.startedAt),
    });
  }

  function arm(sessionId: string, session: Session, delay: number, reason: string): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => void close(sessionId, reason), delay);
    session.timer.unref?.();
  }

  return {
    async open(body) {
      if (body.instanceId !== options.instanceId)
        throw new AcornError("VALIDATION_ERROR", "The resource reference belongs to another NTAcorn instance");
      if (body.serverId !== undefined && body.serverId !== options.serverId)
        throw new AcornError("VALIDATION_ERROR", "The resource reference belongs to another server");
      const channel = await options.open(
        {
          instanceId: body.instanceId,
          projectId: body.projectId,
          environmentId: body.environmentId,
          resourceId: body.resourceId,
          serverId: options.serverId,
        },
        { size: { cols: body.cols, rows: body.rows }, service: body.service }
      );
      const sessionId = Bun.randomUUIDv7();
      const session: Session = {
        channel,
        resourceId: body.resourceId,
        startedAt: performance.now(),
        attached: false,
        timer: undefined,
      };
      sessions.set(sessionId, session);
      arm(sessionId, session, ATTACH_TIMEOUT_MS, "unattached");
      void channel.exited.then(() => {
        // The stream sends `exit` and ends; a session nobody reads goes now.
        if (!session.attached) void close(sessionId, "exited");
      });
      options.log("info", "terminal.opened", { resourceId: body.resourceId });
      return { sessionId };
    },

    output(sessionId, signal) {
      const session = sessionOf(sessionId);
      if (session.attached) throw new AcornError("CONFIG_CONFLICT", "The terminal session is already read");
      session.attached = true;
      arm(sessionId, session, idleTimeoutMs, "idle");
      const { channel } = session;
      const events = (async function* (): AsyncGenerator<SseMessage> {
        try {
          for await (const chunk of channel.output) {
            const event: AgentTerminalEvent = { type: "output", data: Buffer.from(chunk).toString("base64") };
            yield { data: event };
          }
          const { exitCode } = await channel.exited;
          const exit: AgentTerminalEvent = exitCode === undefined ? { type: "exit" } : { type: "exit", exitCode };
          yield { data: exit };
        } finally {
          void close(sessionId, signal.aborted ? "detached" : "exited");
        }
      })();
      return sseResponse(events, signal);
    },

    async input(sessionId, base64) {
      const session = sessionOf(sessionId);
      if (session.attached) arm(sessionId, session, idleTimeoutMs, "idle");
      await session.channel.write(Buffer.from(base64, "base64"));
    },

    async resize(sessionId, size) {
      const session = sessionOf(sessionId);
      if (session.attached) arm(sessionId, session, idleTimeoutMs, "idle");
      await session.channel.resize(size);
    },

    async close(sessionId) {
      if (!sessions.has(sessionId)) throw notFound();
      await close(sessionId, "closed");
    },

    async closeAll() {
      await Promise.all([...sessions.keys()].map(sessionId => close(sessionId, "stopped")));
    },
  };
}

const refuse = async (): Promise<never> => {
  throw new AcornError("NOT_IMPLEMENTED", "This agent opens no terminal");
};

/** Sessions of an agent that has no Docker exec (tests): every open is refused. */
export function unavailableTerminalSessions(): TerminalSessions {
  return {
    open: refuse,
    output: () => {
      throw notFound();
    },
    input: refuse,
    resize: refuse,
    close: refuse,
    closeAll: async () => undefined,
  };
}
