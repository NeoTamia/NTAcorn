import type { treaty } from "@elysia/eden";
import type { AgentApp } from "@neotamia/ntacorn-agent";
import type { AgentClient } from "@neotamia/ntacorn-contracts";

// Lot L (NTA-13, spec M2 4.2): RemoteAgent implements AgentClient over Eden Treaty on the agent's app
// type. `AgentApp` comes from the declarations the agent build writes (apps/agent/dist/index.d.ts),
// never from its sources. Typed stubs posed by the M2 foundation.

export type { AgentApp };
export type AgentTreaty = ReturnType<typeof treaty<AgentApp>>;

/** Eden client of an agent, on the mTLS `fetch` of packages/transport/mtls. */
export function createAgentTreaty(_endpoint: string, _fetch: typeof fetch): AgentTreaty {
  throw new Error("not implemented");
}

export interface RemoteAgentOptions {
  /** Agent endpoint, `https://host:port` (Server.endpoint). */
  endpoint: string;
  /** mTLS fetch (mtlsFetch) holding the control plane client certificate and the pinned fingerprint. */
  fetch: typeof fetch;
  /**
   * How long an operation keeps reattaching to its SSE stream after a disconnection, then fails with
   * AGENT_UNREACHABLE (M2-H). Default DEFAULT_AGENT_REATTACH_TIMEOUT_MS.
   */
  reattachTimeoutMs?: number | undefined;
}

/**
 * AgentClient of a remote server. `deploy`, `build` and `reconcile` start an operation keyed
 * `<deploymentId>:<kind>`, relay its RuntimeEvents to `ctx.emit`, resume with `after=<seq>` after a
 * disconnection and cancel the remote operation when the signal aborts.
 */
export function createRemoteAgent(_options: RemoteAgentOptions): AgentClient {
  throw new Error("not implemented");
}
