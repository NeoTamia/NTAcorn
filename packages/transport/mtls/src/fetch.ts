import { checkServerIdentity, type PeerCertificate } from "node:tls";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { certificateMatchesKey, normalizeFingerprint, parseCertificate } from "./certificate";

// Mutual TLS for the control plane's calls to an agent (I23), on Bun's own fetch. Bun passes the
// server's leaf certificate (with `fingerprint256`) to `tls.checkServerIdentity` once the chain
// verified against `ca`, and a `Bun.FetchSession` runs that check once per connection and then
// reuses the connection. The check replaces Bun's hostname check, so it calls node:tls's first.

export interface MtlsFetchOptions {
  /** Client certificate and key of the control plane (CN controlPlaneSubject). */
  certificatePem: string;
  keyPem: string;
  /** Instance CA: the only trusted root. */
  caPem: string;
  /** Server certificate fingerprint pinned at join (I23). A mismatch is AGENT_REJECTED. */
  pinnedFingerprint?: string | undefined;
  /** Expected CN of the server certificate, `agent:<slug>`. A mismatch is AGENT_REJECTED. */
  expectedSubject?: string | undefined;
}

/** A `fetch` for Eden Treaty that only talks to the pinned agent, and closes its idle connections. */
export type MtlsFetch = typeof fetch & {
  /** Closes the idle connections (after a certificate renewal, or when the server is removed). */
  close(): void;
};

/** Raised from checkServerIdentity: the identity check failed after the chain verified. */
class PeerRejected extends Error {
  override readonly name = "PeerRejected";
}

/** Error codes Bun and node:tls give a failed handshake or certificate verification. */
const TLS_FAILURE =
  /^(EPROTO|ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|SELF_SIGNED_CERT|DEPTH_ZERO_SELF_SIGNED|HOSTNAME_MISMATCH|UNSPECIFIED|INVALID_CA|INVALID_PURPOSE)/;

/** AGENT_REJECTED for a TLS or identity failure, undefined for anything else (network, abort). */
export function tlsRejection(error: unknown): AcornError | undefined {
  if (error instanceof AcornError) return error;
  if (error instanceof PeerRejected) return new AcornError("AGENT_REJECTED", error.message);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && TLS_FAILURE.test(code))
    return new AcornError("AGENT_REJECTED", "TLS verification of the agent failed", { tlsCode: code });
  return undefined;
}

/** The identity check of a verified peer: hostname, then pinned fingerprint, then subject. */
export function verifyPeer(
  hostname: string,
  peer: PeerCertificate,
  expected: { pinnedFingerprint?: string | undefined; expectedSubject?: string | undefined }
): Error | undefined {
  const hostError = checkServerIdentity(hostname, peer);
  if (hostError) return new PeerRejected("The agent certificate does not name its endpoint host");
  if (expected.pinnedFingerprint !== undefined) {
    const actual = typeof peer.fingerprint256 === "string" ? peer.fingerprint256.replaceAll(":", "").toLowerCase() : "";
    if (actual !== expected.pinnedFingerprint)
      return new PeerRejected("The agent certificate does not match the pinned fingerprint");
  }
  if (expected.expectedSubject !== undefined && peer.subject?.CN !== expected.expectedSubject)
    return new PeerRejected("The agent certificate does not carry the expected subject");
  return undefined;
}

/**
 * `fetch` compatible with Eden Treaty that presents the client certificate, verifies the chain
 * against the instance CA only, then the endpoint host, the pinned fingerprint and the subject.
 * Verification is never disabled: a `tls` or `session` option passed per request is dropped, since
 * Bun would use it instead of the session's, and a redirect of the agent is returned, never followed. TLS and identity failures throw AcornError
 * AGENT_REJECTED; network errors and aborts are rethrown as they are.
 */
export function mtlsFetch(options: MtlsFetchOptions): MtlsFetch {
  parseCertificate(options.caPem);
  if (!certificateMatchesKey(options.certificatePem, options.keyPem))
    throw new AcornError("VALIDATION_ERROR", "The client certificate does not match its key");
  const expected = {
    pinnedFingerprint:
      options.pinnedFingerprint === undefined ? undefined : normalizeFingerprint(options.pinnedFingerprint),
    expectedSubject: options.expectedSubject,
  };
  const session = new Bun.FetchSession({
    tls: {
      cert: options.certificatePem,
      key: options.keyPem,
      ca: options.caPem,
      rejectUnauthorized: true,
      checkServerIdentity: (hostname, peer) => verifyPeer(hostname, peer, expected),
    },
  });

  const call = async (input: string | URL | Request, init?: BunFetchRequestInit): Promise<Response> => {
    const { tls: _tls, session: _session, ...rest } = init ?? {};
    try {
      // A redirect would leave the session: plain HTTP, no pin, method and body kept on 307 and 308.
      return await session.fetch(input, { ...rest, redirect: "manual" });
    } catch (error) {
      throw tlsRejection(error) ?? error;
    }
  };
  return Object.assign(call, {
    // Bun's `typeof fetch` carries preconnect; a session connects on its first request instead.
    preconnect: (_url: string | URL) => undefined,
    close: () => session.close(),
  });
}
