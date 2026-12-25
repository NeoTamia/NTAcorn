import {
  AGENT_PATHS,
  AcornError,
  CertificateCsrResponseSchema,
  InstalledCertificateSchema,
  agentSubject,
  controlPlaneSubject,
  type AgentClient,
  type CertificateAuthority,
  type Server,
} from "@neotamia/ntacorn-contracts";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import type { RemoteAgentConnection, RemoteAgentFactory } from "./registry";

// Remote agents (spec M2 4.2, 4.3, I23): the control plane presents a client certificate issued by
// the instance CA (CN `control-plane:<instanceId>`) and pins each agent's server certificate. The
// RemoteAgent and the mTLS fetch come from lots L (packages/agent-client, packages/transport/mtls);
// bootstrap.ts passes them in, so this file only depends on their signatures.

/** The certificate authority, created on first use: the API starts even when openssl is missing. */
export function lazyCertificateAuthority(create: () => CertificateAuthority): CertificateAuthority {
  let ca: CertificateAuthority | undefined;
  const get = () => (ca ??= create());
  return {
    ensure: () => get().ensure(),
    issueClient: subject => get().issueClient(subject),
    signCsr: (csrPem, options) => get().signCsr(csrPem, options),
    fingerprint: certificatePem => get().fingerprint(certificatePem),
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
 * pinned client certificate, so a restart may simply issue a new one. Reissued after 30 days by
 * default, well before the 90 days of a leaf certificate.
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

/** Options of the mTLS fetch, as packages/transport/mtls `mtlsFetch` takes them. */
export interface PinnedFetchOptions {
  certificatePem: string;
  keyPem: string;
  caPem: string;
  pinnedFingerprint?: string | undefined;
  expectedSubject?: string | undefined;
}

export interface RemoteAgentFactoryOptions {
  identity: ControlPlaneIdentity;
  /** ACORN_AGENT_REATTACH_TIMEOUT (M2-H). */
  reattachTimeoutMs: number;
  /** packages/transport/mtls `mtlsFetch`. */
  mtlsFetch: (options: PinnedFetchOptions) => typeof fetch;
  /** packages/agent-client `createRemoteAgent`. */
  createRemoteAgent: (options: { endpoint: string; fetch: typeof fetch; reattachTimeoutMs?: number }) => AgentClient;
}

/** An AgentClient whose calls wait for `load`; a failed load is retried by the next call. */
export function deferredAgent(load: () => Promise<AgentClient>): AgentClient {
  let pending: Promise<AgentClient> | undefined;
  const agent = () => {
    if (!pending) {
      const loading = load();
      loading.catch(() => {
        if (pending === loading) pending = undefined;
      });
      pending = loading;
    }
    return pending;
  };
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

/** Host of an endpoint, as a certificate SAN (IPv6 without its brackets). */
export function endpointHost(endpoint: string): string {
  const url = URL.parse(endpoint);
  if (!url) throw new AcornError("VALIDATION_ERROR", "The agent endpoint is not a URL");
  return url.hostname.replace(/^\[(.*)\]$/, "$1");
}

/** JSON answer of an agent route, checked against its schema; any other answer is AGENT_REJECTED. */
async function agentJson<T extends TSchema>(response: Response, schema: T): Promise<Static<T>> {
  if (!response.ok) throw new AcornError("AGENT_REJECTED", `The agent answered ${response.status}`);
  const body: unknown = await response.json().catch(() => undefined);
  if (!Value.Check(schema, body)) throw new AcornError("AGENT_REJECTED", "The agent answered an unexpected body");
  return body;
}

/**
 * RemoteAgentFactory of the control plane: one pinned mTLS fetch per server, built on first use so
 * the client certificate is only issued once a remote server is reached.
 */
export function createRemoteAgentFactory(options: RemoteAgentFactoryOptions): RemoteAgentFactory {
  return (server: Server): RemoteAgentConnection => {
    const endpoint = server.endpoint;
    if (!endpoint || !server.certificateFingerprint)
      throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} has not joined yet`);
    const pinned = async () => {
      const credentials = await options.identity.get();
      return options.mtlsFetch({
        certificatePem: credentials.certificatePem,
        keyPem: credentials.keyPem,
        caPem: credentials.caCertificatePem,
        pinnedFingerprint: server.certificateFingerprint,
        expectedSubject: agentSubject(server.slug),
      });
    };
    let fetcher: Promise<typeof fetch> | undefined;
    const pinnedFetch = () => {
      if (!fetcher) {
        const loading = pinned();
        loading.catch(() => {
          if (fetcher === loading) fetcher = undefined;
        });
        fetcher = loading;
      }
      return fetcher;
    };
    const url = (path: string) => new URL(path, endpoint).toString();
    const agent = deferredAgent(async () =>
      options.createRemoteAgent({ endpoint, fetch: await pinnedFetch(), reattachTimeoutMs: options.reattachTimeoutMs })
    );
    return {
      ...agent,
      renewal: {
        async csr() {
          const response = await (await pinnedFetch())(url(AGENT_PATHS.certificateCsr), { method: "POST" });
          return (await agentJson(response, CertificateCsrResponseSchema)).csrPem;
        },
        async install(certificatePem) {
          const response = await (
            await pinnedFetch()
          )(url(AGENT_PATHS.certificate), {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ certificatePem }),
          });
          return agentJson(response, InstalledCertificateSchema);
        },
      },
    };
  };
}
