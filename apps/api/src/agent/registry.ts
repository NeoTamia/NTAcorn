import { AcornError, LOCAL_SERVER_ID, type AgentClient, type AgentRegistry } from "@neotamia/ntacorn-contracts";

/**
 * Provisional AgentRegistry of the M2 foundation: every environment is on the local server, since
 * the API cannot create remote servers or move an environment yet. Lot M replaces it with the
 * registry that reads `environments.server_id` and builds a RemoteAgent per remote server.
 */
export function createLocalAgentRegistry(local: AgentClient): AgentRegistry {
  const forServer = (serverId: string): AgentClient => {
    if (serverId !== LOCAL_SERVER_ID) throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);
    return local;
  };
  return {
    forServer,
    forEnvironment: async () => forServer(LOCAL_SERVER_ID),
  };
}
