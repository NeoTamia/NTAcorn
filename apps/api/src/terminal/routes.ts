import {
  AcornError,
  CreateTerminalSessionSchema,
  ResourceParamsSchema,
  TerminalSessionSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { websocket } from "elysia/websocket";
import { requestMeta } from "../audit/service";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { TerminalConnection, TerminalService } from "./service";

const unavailable = () => new AcornError("NOT_IMPLEMENTED", "The terminal is not available on this API");

/**
 * The terminal session (M4-E): `POST /resources/:resourceId/terminal`, registered after the guard
 * of routes/v1.ts, which checks the `terminal` capability on the resource and audits
 * `terminal.opened` (authz/routes.ts). The service checks it again with the same authorizer.
 */
export function terminalSessionRoutes({
  authenticator,
  terminal,
}: {
  authenticator: Authenticator;
  terminal: TerminalService | undefined;
}) {
  return new Elysia({ name: "api-v1-terminal-session" }).use(principalPlugin(authenticator)).post(
    "/resources/:resourceId/terminal",
    {
      params: ResourceParamsSchema,
      body: CreateTerminalSessionSchema,
      response: responses({ 201: TerminalSessionSchema }),
    },
    async ({ principal, params, body, request, server, status }) => {
      const caller = requirePrincipal(principal);
      if (!terminal) throw unavailable();
      return status(201, await terminal.createSession(caller, params.resourceId, body, requestMeta(request, server)));
    }
  );
}

/**
 * The terminal's WebSocket (TERMINAL_WS_PATH), registered before the guard of routes/v1.ts: a
 * browser WebSocket carries no Authorization header. The session token of its first frame
 * authenticates it, never a query string.
 */
export function terminalSocketRoutes({ terminal }: { terminal: TerminalService | undefined }) {
  const connections = new Map<string, TerminalConnection>();

  return new Elysia({ name: "api-v1-terminal-socket" }).use(websocket()).ws("/terminal", {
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
