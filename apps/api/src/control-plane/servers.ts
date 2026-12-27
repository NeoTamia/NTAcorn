import {
  AcornError,
  JOIN_TOKEN_TTL_MS,
  LEAF_CERTIFICATE_DAYS,
  agentSubject,
  controlPlaneSubject,
  type AgentCa,
  type CreateServer,
  type CreateServerResult,
  type JoinRequest,
  type JoinResponse,
  type RotateJoinTokenResult,
  type Server,
  type ServerList,
  type UpdateServer,
} from "@neotamia/ntacorn-contracts";
import { endpointSan } from "@neotamia/ntacorn-transport-mtls";
import type { ControlPlaneDependencies } from "./types";

/** Address of the agent the operator fills in: the control plane learns the endpoint at the join. */
const ENDPOINT_PLACEHOLDER = "https://<node-address>:7443";
const PUBLIC_URL_PLACEHOLDER = "<ACORN_PUBLIC_URL>";
const BIND_PLACEHOLDER = "<node-address>";

/** The host of an endpoint, as the CA writes it in the SAN: no brackets, lower case. */
const hostOf = (endpoint: string): string => endpointSan(endpoint).toLowerCase();
const normalizeHost = (host: string): string => host.replace(/^\[|\]$/g, "").toLowerCase();

/**
 * The first start of deploy/agent/compose.yaml (lot K), ready to copy once the placeholders are set.
 * With the server's expected endpoint host (L5), the endpoint is filled in with it.
 */
export function joinCommand(
  token: string,
  publicUrl: string | undefined,
  endpointHost?: string,
  caFingerprint?: string
): string {
  const endpoint = endpointHost
    ? `https://${endpointHost.includes(":") ? `[${endpointHost}]` : endpointHost}:7443`
    : ENDPOINT_PLACEHOLDER;
  return [
    "DOCKER_GID=$(stat -c %g /var/run/docker.sock)",
    `ACORN_CONTROL_PLANE_URL=${publicUrl ?? PUBLIC_URL_PLACEHOLDER}`,
    // NTA-112: the agent joins only a control plane whose CA has this SHA-256.
    ...(caFingerprint ? [`ACORN_CA_FINGERPRINT=${caFingerprint}`] : []),
    `ACORN_JOIN_TOKEN=${token}`,
    `ACORN_AGENT_ENDPOINT=${endpoint}`,
    `ACORN_BIND_ADDRESS=${BIND_PLACEHOLDER}`,
    "docker compose -f deploy/agent/compose.yaml up -d",
  ].join(" ");
}

/** A declared host, checked as the CA checks a SAN (L5). */
function expectedHost(host: string): string {
  const normalized = normalizeHost(host);
  const bracketed = normalized.includes(":") ? `[${normalized}]` : normalized;
  return hostOf(`https://${bracketed}:7443`);
}

/**
 * Servers and the agent join (spec M2 2, 4.3). A remote server is created `pending` with a join
 * token returned once; the agent joins with it (I22), its CSR is signed by the instance CA and the
 * certificate fingerprint pinned (I23). The heartbeat then turns it online.
 */
export function createServerService(dependencies: ControlPlaneDependencies) {
  const { repositories, agents, log } = dependencies;

  const find = async (serverId: string): Promise<Server> => {
    const server = await repositories.servers.get(serverId);
    if (!server) throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);
    return server;
  };

  const certificateAuthority = () => {
    if (!dependencies.certificateAuthority)
      throw new AcornError("UNSUPPORTED", "The instance certificate authority is not configured");
    return dependencies.certificateAuthority;
  };

  /** SHA-256 of the instance CA certificate (NTA-112); undefined without a CA. */
  async function caFingerprint(): Promise<string | undefined> {
    const ca = dependencies.certificateAuthority;
    if (!ca) return undefined;
    return ca.fingerprint((await ca.ensure()).caCertificatePem);
  }

  async function issueToken(server: Server): Promise<RotateJoinTokenResult> {
    if (server.kind === "local") throw new AcornError("FORBIDDEN", "The local server needs no join token");
    const { token, record } = await repositories.joinTokens.issue(server.id, { ttlMs: JOIN_TOKEN_TTL_MS });
    return {
      joinToken: token,
      joinCommand: joinCommand(token, dependencies.publicUrl, server.expectedEndpointHost, await caFingerprint()),
      expiresAt: record.expiresAt,
    };
  }

  return {
    list: async (): Promise<ServerList> => ({ items: await repositories.servers.list() }),

    async create(input: CreateServer): Promise<CreateServerResult> {
      const server = await repositories.servers.create({
        ...input,
        ...(input.expectedEndpointHost === undefined
          ? {}
          : { expectedEndpointHost: expectedHost(input.expectedEndpointHost) }),
      });
      agents.remember?.(server);
      log("info", "server.created", { serverId: server.id });
      return { server, ...(await issueToken(server)) };
    },

    get: (serverId: string): Promise<Server> => find(serverId),

    /** Environments on the server, in one request (web server page). */
    async environments(serverId: string) {
      await find(serverId);
      return { items: await repositories.environments.listByServer(serverId) };
    },

    async update(serverId: string, input: UpdateServer): Promise<Server> {
      await find(serverId);
      const host = input.expectedEndpointHost;
      const updated = await repositories.servers.update(serverId, {
        ...input,
        ...(host === undefined || host === null ? {} : { expectedEndpointHost: expectedHost(host) }),
      });
      if (!updated) throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);
      agents.remember?.(updated);
      return updated;
    },

    /** Refused with SERVER_IN_USE while environments use it; the local server cannot go. */
    async remove(serverId: string): Promise<{ status: "accepted" }> {
      const server = await find(serverId);
      if (server.kind === "local") throw new AcornError("FORBIDDEN", "The local server cannot be removed");
      // The row goes at once once no environment uses it (the foreign key decides, atomically):
      // `removing` is never stored, and the join tokens cascade.
      if (!(await repositories.servers.remove(serverId)))
        throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);
      agents.forget?.(serverId);
      log("info", "server.removed", { serverId });
      return { status: "accepted" };
    },

    /** A fresh token: the unused ones are revoked. Also how an agent that lost its state joins again. */
    rotateJoinToken: async (serverId: string): Promise<RotateJoinTokenResult> => issueToken(await find(serverId)),

    /** Public (NTA-112): the CA certificate an agent checks against ACORN_CA_FINGERPRINT first. */
    async caCertificate(): Promise<AgentCa> {
      const { caCertificatePem } = await certificateAuthority().ensure();
      return { caCertificatePem };
    },

    /** Authenticated by the join token (I22), not by the admin token. The token is never logged. */
    async join(request: JoinRequest): Promise<JoinResponse> {
      const ca = certificateAuthority();
      const invalid = () => new AcornError("JOIN_TOKEN_INVALID", "The join token is unknown, expired or already used");
      // The token is checked first and spent last: a transient failure in between (5xx) leaves it
      // usable, so the agent can retry. A 401 tells it not to.
      const found = await repositories.joinTokens.find(request.token);
      if (!found) throw invalid();
      const server = await repositories.servers.get(found.serverId);
      if (!server || server.kind !== "remote" || server.status === "removing") throw invalid();
      const instance = await repositories.instance.get();
      if (!instance) throw new AcornError("INTERNAL_ERROR", "The instance settings are not initialized");
      // L5: the token holder no longer chooses where the heartbeat connects when the operator
      // declared the host. Checked before the token is spent, so the right agent may still join.
      if (server.expectedEndpointHost !== undefined && hostOf(request.endpoint) !== server.expectedEndpointHost)
        throw new AcornError("VALIDATION_ERROR", "The agent endpoint is not on the host declared for this server");

      // The CA imposes the CN and the SAN, whatever the CSR asks for: only its key is used.
      const certificatePem = await ca.signCsr(request.csrPem, {
        subject: agentSubject(server.slug),
        sans: [endpointSan(request.endpoint)],
        days: LEAF_CERTIFICATE_DAYS,
      });
      const { caCertificatePem } = await ca.ensure();
      // I22: of concurrent joins with one token, only the one that spends it gets its certificate.
      const token = await repositories.joinTokens.consume(request.token);
      if (!token) throw invalid();
      const pinned = await repositories.servers.setIdentity(server.id, {
        endpoint: request.endpoint.replace(/\/$/, ""),
        certificateFingerprint: ca.fingerprint(certificatePem),
        // The expiry of the certificate just signed, which the renewal follows (L6).
        certificateExpiresAt: ca.notAfter(certificatePem),
        agentVersion: request.agentVersion,
      });
      if (!pinned) throw new AcornError("JOIN_TOKEN_INVALID", "The join token is unknown, expired or already used");
      agents.remember?.(pinned);
      log("info", "server.joined", { serverId: server.id });
      dependencies.onServerJoined?.(pinned);
      return {
        serverId: server.id,
        instanceId: instance.instanceId,
        certificatePem,
        caCertificatePem,
        controlPlaneSubject: controlPlaneSubject(instance.instanceId),
      };
    },
  };
}
