import {
  AcornError,
  LOCAL_SERVER_ID,
  type AgentClient,
  type AgentRegistry,
  type CertificateCsrResponse,
  type InstalledCertificate,
  type Server,
} from "@neotamia/ntacorn-contracts";
import type { EnvironmentRepository, ServerRepository } from "@neotamia/ntacorn-database";

/**
 * The agent of a joined remote server, pinned to its endpoint and certificate fingerprint: the
 * RemoteAgent of packages/agent-client, whose certificate renewal (spec M2 4.3) is not part of the
 * AgentClient port.
 */
export interface RemoteAgentConnection extends AgentClient {
  /** Renewal, step 1 (`POST /v1/certificate/csr`): a CSR for a key the agent keeps. */
  createCertificateCsr(): Promise<CertificateCsrResponse>;
  /** Renewal, step 2 (`PUT /v1/certificate`): the agent swaps its TLS identity. */
  installCertificate(certificatePem: string): Promise<InstalledCertificate>;
  /** Closes the idle pinned connections, once the pin changed or the server is gone. */
  close(): void;
}

/**
 * Builds the connection to a remote server's agent (bootstrap: the RemoteAgent of
 * packages/agent-client over the mTLS fetch of packages/transport/mtls; tests: fakes). Called with
 * a server that has an endpoint and a pinned fingerprint, again whenever either changes.
 */
export type RemoteAgentFactory = (server: Server) => RemoteAgentConnection;

/** Where the registry reads servers and the server of an environment. */
export interface AgentDirectory {
  servers: Pick<ServerRepository, "get">;
  environments: Pick<EnvironmentRepository, "findById">;
}

export interface AgentRegistryOptions {
  /** LocalAgent of the local server; absent when ACORN_LOCAL_AGENT=false. */
  local?: AgentClient | undefined;
  directory: AgentDirectory;
  createRemote: RemoteAgentFactory;
}

/** AgentRegistry of the control plane, with what the heartbeat, the join and the routes tell it. */
export interface ServerAgents extends AgentRegistry {
  /** Records the latest state of a server, as read from the database. */
  remember(server: Server): void;
  forget(serverId: string): void;
  /** Servers whose state the registry holds. */
  known(): Server[];
  /**
   * The agent of a server whatever its status (heartbeat, probes, reconcile): null when it has none,
   * that is a disabled local agent or a remote server that has not joined yet.
   */
  agentOf(server: Server): AgentClient | null;
  /** The remote connection of a joined remote server, for its certificate renewal. */
  remoteOf(server: Server): RemoteAgentConnection | null;
}

const joined = (server: Server): server is Server & { endpoint: string; certificateFingerprint: string } =>
  server.kind === "remote" && server.endpoint !== undefined && server.certificateFingerprint !== undefined;

/**
 * The AgentRegistry of the control plane (spec M2 3.3): the local server is the in-process
 * LocalAgent, a remote server the RemoteAgent built for its endpoint and pinned fingerprint. A
 * server that is not online fails at once with AGENT_UNREACHABLE (I24). `forServer` answers from the
 * states it was told about; `forEnvironment` reads the environment's server again first, so a
 * deployment sees the status the heartbeat stored last.
 */
export function createAgentRegistry(options: AgentRegistryOptions): ServerAgents {
  const { local, directory, createRemote } = options;
  const servers = new Map<string, Server>();
  const connections = new Map<string, { key: string; connection: RemoteAgentConnection }>();

  function remoteOf(server: Server): RemoteAgentConnection | null {
    if (!joined(server)) return null;
    // A renewal or a new join changes the pin: the connection is rebuilt for it.
    const key = `${server.endpoint}|${server.certificateFingerprint}|${server.slug}`;
    const cached = connections.get(server.id);
    if (cached?.key === key) return cached.connection;
    cached?.connection.close();
    const connection = createRemote(server);
    connections.set(server.id, { key, connection });
    return connection;
  }

  function agentOf(server: Server): AgentClient | null {
    return server.kind === "local" ? (local ?? null) : remoteOf(server);
  }

  function forServer(serverId: string): AgentClient {
    const server = servers.get(serverId);
    if (serverId === LOCAL_SERVER_ID && (!server || server.kind === "local")) {
      if (!local) throw new AcornError("AGENT_UNREACHABLE", "The local agent is disabled (ACORN_LOCAL_AGENT=false)");
      return local;
    }
    if (!server) throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);
    if (server.status !== "online")
      throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} is ${server.status}`);
    const agent = agentOf(server);
    if (!agent) throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} has no agent`);
    return agent;
  }

  return {
    forServer,
    async forEnvironment(environmentId) {
      const environment = await directory.environments.findById(environmentId);
      if (!environment) throw new AcornError("ENVIRONMENT_NOT_FOUND", `Environment ${environmentId} not found`);
      const serverId = environment.serverId ?? LOCAL_SERVER_ID;
      const server = await directory.servers.get(serverId);
      if (server) servers.set(server.id, server);
      else servers.delete(serverId);
      return forServer(serverId);
    },
    remember(server) {
      servers.set(server.id, server);
    },
    forget(serverId) {
      servers.delete(serverId);
      connections.get(serverId)?.connection.close();
      connections.delete(serverId);
    },
    known: () => [...servers.values()],
    agentOf,
    remoteOf,
  };
}
