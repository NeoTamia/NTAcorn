import {
  DomainParamsSchema,
  EdgeStatsListSchema,
  EdgeStatsQuerySchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { ObservabilityService } from "./service";

/** Edge statistics (lot AB, M5-G). Behind the guard of routes/v1.ts. */
export function observabilityRoutes({
  authenticator,
  observability,
}: {
  authenticator: Authenticator;
  observability: ObservabilityService;
}) {
  return new Elysia({ name: "api-v1-observability" })
    .use(principalPlugin(authenticator))
    .get(
      "/edge/stats",
      { query: EdgeStatsQuerySchema, response: responses({ 200: EdgeStatsListSchema }) },
      ({ principal, query }) => observability.edgeStats(requirePrincipal(principal), query)
    )
    .get(
      "/domains/:domainId/stats",
      { params: DomainParamsSchema, query: EdgeStatsQuerySchema, response: responses({ 200: EdgeStatsListSchema }) },
      ({ principal, params, query }) => observability.domainStats(requirePrincipal(principal), params.domainId, query)
    );
}
