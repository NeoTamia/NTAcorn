import { AcornError, ERROR_DETAILS, type ErrorCode } from "@neotamia/ntacorn-contracts";
import { Elysia, NotFound, ParseError, ValidationError, problem, setupTypebox } from "elysia";
import { agentRoutes } from "./routes/v1";
import type { AgentService } from "./service";
import { terminalRoutes, unavailableTerminalSessions, type TerminalSessions } from "./terminal";

// Routes use the shared TypeBox contracts instead of Elysia's `t` (same reason as apps/api).
setupTypebox();

/** HTTP statuses of the problems the agent answers. */
type ProblemStatus = 400 | 401 | 403 | 404 | 409 | 412 | 422 | 500 | 501 | 502 | 503;

/** RFC 9457 problem with the stable code of the contracts; `type` is its kebab-case slug. */
function problemOf(status: ProblemStatus, code: string, title: string, detail?: string) {
  return problem(status, {
    type: code.toLowerCase().replaceAll("_", "-"),
    code,
    title,
    ...(detail ? { detail } : {}),
  });
}

const problemFor = (code: ErrorCode, detail?: string) =>
  // ERROR_DETAILS types its statuses as `number`; these are the ones it holds.
  problemOf(ERROR_DETAILS[code].status as ProblemStatus, code, ERROR_DETAILS[code].title, detail);

export interface AgentAppDependencies {
  service: AgentService;
  /** Terminal sessions (M4-E). Absent: every terminal is refused. */
  terminals?: TerminalSessions | undefined;
}

/**
 * The agent's HTTP app (NTA-18, lot K). Served over mutual TLS by the bootstrap; only the control
 * plane's client certificate reaches it (I23).
 */
export function createAgentApp(dependencies: AgentAppDependencies) {
  return new Elysia()
    .onError(({ error }) => {
      if (error instanceof ValidationError && error.status === 422)
        return problemOf(422, "VALIDATION_ERROR", "Invalid request");
      if (error instanceof ParseError) return problemOf(400, "PARSE_ERROR", "Invalid request body");
      if (error instanceof NotFound) return problemOf(404, "NOT_FOUND", "Route not found");
      // AcornError messages are safe to show by contract; anything else stays on the node.
      if (error instanceof AcornError) return problemFor(error.code, error.message);
      return problemFor("INTERNAL_ERROR");
    })
    .use(agentRoutes(dependencies.service))
    .use(terminalRoutes(dependencies.terminals ?? unavailableTerminalSessions()));
}

// apps/agent/dist/index.d.ts exports this type: packages/agent-client builds its Eden client on it.
export type AgentApp = ReturnType<typeof createAgentApp>;
