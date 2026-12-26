import { AuditEventListSchema, AuditQuerySchema, type Authenticator } from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { AuditService } from "./service";

/** GET /audit (lot V): most recent first, paged by event id. Behind the 401 guard of routes/v1.ts. */
export function auditRoutes({ authenticator, audit }: { authenticator: Authenticator; audit: AuditService }) {
  return new Elysia({ name: "api-v1-audit" })
    .use(principalPlugin(authenticator))
    .get(
      "/audit",
      { query: AuditQuerySchema, response: responses({ 200: AuditEventListSchema }) },
      ({ principal, query }) => audit.list(requirePrincipal(principal), query)
    );
}
