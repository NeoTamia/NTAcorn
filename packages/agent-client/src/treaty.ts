import { treaty } from "@elysia/eden";
import type { AgentApp } from "@neotamia/ntacorn-agent";

// `AgentApp` comes from the declarations the agent build writes (apps/agent/dist/index.d.ts), never
// from its sources, like api-client with the API.

export type { AgentApp };
export type AgentTreaty = ReturnType<typeof treaty<AgentApp>>;

/**
 * Eden client of an agent, on the mTLS `fetch` of packages/transport/mtls. Dates stay ISO strings:
 * the agent protocol carries timestamps as strings, like the other port payloads.
 */
export function createAgentTreaty(endpoint: string, fetch: typeof globalThis.fetch): AgentTreaty {
  return treaty<AgentApp>(endpoint, { fetcher: fetch, parseDate: false });
}
