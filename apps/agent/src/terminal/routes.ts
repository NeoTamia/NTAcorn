import {
  AGENT_TERMINAL_PATHS,
  AcceptedSchema,
  AgentTerminalInputBodySchema,
  AgentTerminalOpenBodySchema,
  AgentTerminalOpenResultSchema,
  AgentTerminalParamsSchema,
  ApiProblemSchema,
  TerminalSizeSchema,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import type { TerminalSessions } from "./sessions";

const responses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...success,
  403: ApiProblemSchema,
  404: ApiProblemSchema,
  409: ApiProblemSchema,
  422: ApiProblemSchema,
  500: ApiProblemSchema,
  501: ApiProblemSchema,
  503: ApiProblemSchema,
});
const ACCEPTED = { status: "accepted" } as const;

/**
 * Terminal routes of the agent (M4-E), paths from AGENT_TERMINAL_PATHS. Like every agent route,
 * only the control plane's client certificate reaches them (I23).
 */
export function terminalRoutes(sessions: TerminalSessions) {
  return new Elysia({ name: "agent-v1-terminal" })
    .post(
      AGENT_TERMINAL_PATHS.sessions,
      { body: AgentTerminalOpenBodySchema, response: responses({ 201: AgentTerminalOpenResultSchema }) },
      async ({ body, status }) => status(201, await sessions.open(body))
    )
    .get(
      AGENT_TERMINAL_PATHS.output,
      { params: AgentTerminalParamsSchema, response: responses({}) },
      ({ params, request }) => sessions.output(params.sessionId, request.signal)
    )
    .post(
      AGENT_TERMINAL_PATHS.input,
      {
        params: AgentTerminalParamsSchema,
        body: AgentTerminalInputBodySchema,
        response: responses({ 202: AcceptedSchema }),
      },
      async ({ params, body, status }) => {
        await sessions.input(params.sessionId, body.data);
        return status(202, ACCEPTED);
      }
    )
    .post(
      AGENT_TERMINAL_PATHS.resize,
      { params: AgentTerminalParamsSchema, body: TerminalSizeSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ params, body, status }) => {
        await sessions.resize(params.sessionId, body);
        return status(202, ACCEPTED);
      }
    )
    .delete(
      AGENT_TERMINAL_PATHS.session,
      { params: AgentTerminalParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ params, status }) => {
        await sessions.close(params.sessionId);
        return status(202, ACCEPTED);
      }
    );
}
