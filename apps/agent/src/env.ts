// Configuration of the agent (spec M2 4.4), read once at start and validated before listening.

export interface AgentEnv {
  /** ACORN_CONTROL_PLANE_URL: the API the agent joins. */
  controlPlaneUrl: string;
  /** ACORN_JOIN_TOKEN (or _FILE): first start only; the saved state makes it unnecessary afterwards. */
  joinToken: string | undefined;
  /** ACORN_AGENT_ENDPOINT: public https URL of this agent, declared at join. */
  endpoint: string;
  /** ACORN_AGENT_LISTEN: `host:port`, default 0.0.0.0:7443. */
  listen: { hostname: string; port: number };
  /** ACORN_AGENT_STATE_DIR: key, certificates and runtime state, default /var/lib/acorn. */
  stateDir: string;
  /** ACORN_DOCKER_SOCKET. */
  dockerSocket: string | undefined;
  /** ACORN_EDGE_CONTAINER, default acorn-caddy. */
  edgeContainer: string;
}

export async function loadAgentEnv(): Promise<AgentEnv> {
  throw new Error("not implemented");
}
