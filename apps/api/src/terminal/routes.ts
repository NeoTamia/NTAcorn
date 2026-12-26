import {
  AcornError,
  CreateTerminalSessionSchema,
  ResourceParamsSchema,
  TerminalSessionSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { websocket } from "elysia/websocket";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { TerminalConnection, TerminalService } from "./service";

const unavailable = () => new AcornError("NOT_IMPLEMENTED", "The terminal is not available on this API");

/**
 * Browser terminal routes (M4-E), registered in routes/v1.ts before the 401 guard, since a browser
 * WebSocket carries no Authorization header:
 * - `POST /resources/:resourceId/terminal` authenticates itself (UNAUTHORIZED without a principal)
 *   and checks the `terminal` capability;
 * - the WebSocket `/terminal` (TERMINAL_WS_PATH) is authenticated by the session token of its first
 *   frame, never by a query string.
 */
export function terminalRoutes({
  authenticator,
  terminal,
}: {
  authenticator: Authenticator;
  terminal: TerminalService | undefined;
}) {
  const connections = new Map<string, TerminalConnection>();

  return new Elysia({ name: "api-v1-terminal" })
    .use(websocket())
    .use(principalPlugin(authenticator))
    .post(
      "/resources/:resourceId/terminal",
      {
        params: ResourceParamsSchema,
        body: CreateTerminalSessionSchema,
        response: responses({ 201: TerminalSessionSchema }),
      },
      async ({ principal, params, body, request, server, status }) => {
        const caller = requirePrincipal(principal);
        if (!terminal) throw unavailable();
        const ip = server?.requestIP(request)?.address;
        const userAgent = request.headers.get("user-agent") ?? undefined;
        return status(201, await terminal.createSession(caller, params.resourceId, body, { ip, userAgent }));
      }
    )
    .ws("/terminal", {
      open(ws) {
        if (!terminal) {
          ws.close(4500, "error");
          return;
        }
        connections.set(
          ws.id,
          terminal.connect({
            text: message => void ws.send(JSON.stringify(message)),
            binary: data => void ws.raw.sendBinary(data),
            close: (code, reason) => ws.close(code, reason),
          })
        );
      },
      message(ws, message) {
        connections.get(ws.id)?.message(message);
      },
      close(ws) {
        connections.get(ws.id)?.closed();
        connections.delete(ws.id);
      },
    });
}
