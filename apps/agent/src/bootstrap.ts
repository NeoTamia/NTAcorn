import type { AgentEnv } from "./env";

// Composition root of the agent (lot K): createDockerRuntime with the server label, builders, git
// fetcher and Caddy edge, the operation manager, the join on first start, then the mTLS server.

export interface RunningAgent {
  stop(): Promise<void>;
}

export async function startAgent(_env: AgentEnv): Promise<RunningAgent> {
  throw new Error("not implemented");
}
