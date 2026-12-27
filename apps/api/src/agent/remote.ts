import type { RemoteAgent, RemoteAgentOptions } from "@neotamia/ntacorn-agent-client";
import {
  AcornError,
  agentSubject,
  controlPlaneSubject,
  type AgentClient,
  type CertificateAuthority,
  type Server,
} from "@neotamia/ntacorn-contracts";
import type { MtlsFetch, MtlsFetchOptions } from "@neotamia/ntacorn-transport-mtls";
import type { RemoteAgentConnection, RemoteAgentFactory } from "./registry";

// Remote agents (spec M2 4.2, 4.3, I23): the control plane presents a client certificate issued by
// the instance CA (CN `control-plane:<instanceId>`) and pins each agent's server certificate. The
// RemoteAgent and the mTLS fetch come from lot L (packages/agent-client, packages/transport/mtls);
// bootstrap.ts passes them in, so tests can replace them and this file only uses their types.

/** The certificate authority, created on first use: the API starts even when openssl is missing. */
export function lazyCertificateAuthority(create: () => CertificateAuthority): CertificateAuthority {
  let ca: CertificateAuthority | undefined;
  const get = () => (ca ??= create());
  return {
    ensure: () => get().ensure(),
    issueClient: subject => get().issueClient(subject),
    signCsr: (csrPem, options) => get().signCsr(csrPem, options),
    fingerprint: certificatePem => get().fingerprint(certificatePem),
    notAfter: certificatePem => get().notAfter(certificatePem),
  };
}

export interface ControlPlaneCredentials {
  certificatePem: string;
  keyPem: string;
  caCertificatePem: string;
}

export interface ControlPlaneIdentity {
  /** The client certificate of the control plane, issued again once older than `maxAgeMs`. */
  get(): Promise<ControlPlaneCredentials>;
}

/**
 * Client identity of the control plane, kept in memory: agents check the chain and the CN, never a
 * pinned client certificate, so each start issues a new one. Reissued after 30 days by default,
 * well before the 90 days of a client certificate, so a long-running API never presents an expired one.
 */
export function createControlPlaneIdentity(options: {
  ca: CertificateAuthority;
  instanceId: string;
  maxAgeMs?: number | undefined;
  now?: () => number;
}): ControlPlaneIdentity {
  const maxAgeMs = options.maxAgeMs ?? 30 * 86_400_000;
  const now = options.now ?? Date.now;
  let current: { issuedAt: number; credentials: Promise<ControlPlaneCredentials> } | undefined;
  return {
    get() {
      if (!current || now() - current.issuedAt > maxAgeMs) {
        const issuing = {
          issuedAt: now(),
          credentials: (async () => {
            const { caCertificatePem } = await options.ca.ensure();
            const client = await options.ca.issueClient(controlPlaneSubject(options.instanceId));
            return { ...client, caCertificatePem };
          })(),
        };
        // A failed issuance is retried by the next call instead of being kept.
        issuing.credentials.catch(() => {
          if (current === issuing) current = undefined;
        });
        current = issuing;
      }
      return current.credentials;
    },
  };
}

export interface RemoteAgentFactoryOptions {
  identity: ControlPlaneIdentity;
  /** ACORN_AGENT_REATTACH_TIMEOUT (M2-H). */
  reattachTimeoutMs: number;
  /** packages/transport/mtls `mtlsFetch`. */
  mtlsFetch: (options: MtlsFetchOptions) => MtlsFetch;
  /** packages/agent-client `createRemoteAgent`. */
  createRemoteAgent: (options: RemoteAgentOptions) => RemoteAgent;
}

/** Memoizes `load`; a failed load is retried by the next call instead of being kept. */
function retried<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (!pending) {
      const loading = load();
      loading.catch(() => {
        if (pending === loading) pending = undefined;
      });
      pending = loading;
    }
    return pending;
  };
}

/** An AgentClient whose calls wait for `load`; a failed load is retried by the next call. */
export function deferredAgent(load: () => Promise<AgentClient>): AgentClient {
  const agent = retried(load);
  return {
    deploy: async (spec, ctx) => (await agent()).deploy(spec, ctx),
    restart: async ref => (await agent()).restart(ref),
    stop: async ref => (await agent()).stop(ref),
    remove: async (ref, removal) => (await agent()).remove(ref, removal),
    async *logs(ref, logOptions) {
      yield* (await agent()).logs(ref, logOptions);
    },
    health: async () => (await agent()).health(),
    reconcile: async (desired, ctx) => (await agent()).reconcile(desired, ctx),
    build: async (request, ctx) => (await agent()).build(request, ctx),
    probeCertificates: async hosts => (await agent()).probeCertificates(hosts),
  };
}

/**
 * RemoteAgentFactory of the control plane: per server, one mTLS fetch pinned to its certificate and
 * one RemoteAgent, built on first use so the client certificate is only issued once a remote
 * server is reached. A server that is not online never gets here: the registry fails it first (I24),
 * since the RemoteAgent itself retries an unreachable agent for `reattachTimeoutMs`.
 */
export function createRemoteAgentFactory(options: RemoteAgentFactoryOptions): RemoteAgentFactory {
  return (server: Server): RemoteAgentConnection => {
    const endpoint = server.endpoint;
    if (!endpoint || !server.certificateFingerprint)
      throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} has not joined yet`);
    let fetch: MtlsFetch | undefined;
    let closed = false;
    const remote = retried(async () => {
      const credentials = await options.identity.get();
      fetch = options.mtlsFetch({
        certificatePem: credentials.certificatePem,
        keyPem: credentials.keyPem,
        caPem: credentials.caCertificatePem,
        pinnedFingerprint: server.certificateFingerprint,
        expectedSubject: agentSubject(server.slug),
      });
      // Closed while the credentials were loading: release the fetch at once.
      if (closed) fetch.close();
      return options.createRemoteAgent({
        endpoint,
        fetch,
        serverId: server.id,
        reattachTimeoutMs: options.reattachTimeoutMs,
      });
    });
    return {
      ...deferredAgent(remote),
      createCertificateCsr: async () => (await remote()).createCertificateCsr(),
      installCertificate: async certificatePem => (await remote()).installCertificate(certificatePem),
      // M5-L (lot AE): manual certificates of the node's edge.
      installManualCertificate: async (certificateId, body) => {
        const agent = await remote();
        if (!agent.installManualCertificate)
          throw new AcornError("NOT_IMPLEMENTED", "This agent has no manual certificates");
        return agent.installManualCertificate(certificateId, body);
      },
      removeManualCertificate: async certificateId => {
        const agent = await remote();
        if (!agent.removeManualCertificate)
          throw new AcornError("NOT_IMPLEMENTED", "This agent has no manual certificates");
        return agent.removeManualCertificate(certificateId);
      },
      close() {
        closed = true;
        fetch?.close();
      },
    };
  };
}
