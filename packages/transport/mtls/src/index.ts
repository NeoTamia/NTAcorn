import type { CertificateAuthority } from "@neotamia/ntacorn-contracts";

// Lot L (NTA-24, spec M2 M2-C, 4.3): the instance CA on the openssl CLI (ECDSA P-256), the agent's
// key and CSR, a mutual TLS `fetch` for the control plane and the TLS options of the agent server.
// Typed stubs posed by the M2 foundation. Rules: no new npm dependency (openssl is a system CLI),
// key files in mode 0600, and certificate verification is never disabled.

export interface OpensslCertificateAuthorityOptions {
  /** ACORN_CA_DIR: holds the CA key and certificate, created on the first ensure(). */
  dir: string;
  /** openssl binary. Default `openssl` from PATH. */
  openssl?: string | undefined;
}

/** CertificateAuthority port on the openssl CLI: CA valid CA_CERTIFICATE_DAYS, leaves signed per call. */
export function createOpensslCertificateAuthority(_options: OpensslCertificateAuthorityOptions): CertificateAuthority {
  throw new Error("not implemented");
}

export interface CsrOptions {
  /** CN, `agent:<slug>` for an agent (agentSubject). */
  subject: string;
  /** DNS names or IP addresses, the host of the agent endpoint. */
  sans: string[];
  openssl?: string | undefined;
}

/** A fresh ECDSA P-256 key and its CSR. The key never leaves the node. */
export async function createCsr(_options: CsrOptions): Promise<{ csrPem: string; keyPem: string }> {
  throw new Error("not implemented");
}

/** What the transport reads from a certificate. */
export interface CertificateInfo {
  subject: string;
  sans: string[];
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  /** SHA-256 of the DER encoding, lowercase hex (CertificateAuthority.fingerprint). */
  fingerprint: string;
}

/** Parses a PEM certificate. Throws AcornError VALIDATION_ERROR on anything else. */
export function inspectCertificate(_certificatePem: string): CertificateInfo {
  throw new Error("not implemented");
}

export interface MtlsFetchOptions {
  /** Client certificate and key of the control plane (CN controlPlaneSubject). */
  certificatePem: string;
  keyPem: string;
  /** Instance CA: the only trusted root. */
  caPem: string;
  /** Server certificate fingerprint pinned at join (I23). A mismatch is AGENT_REJECTED. */
  pinnedFingerprint?: string | undefined;
  /** Expected CN of the server certificate. */
  expectedSubject?: string | undefined;
}

/**
 * `fetch` compatible with Eden Treaty that presents the client certificate through Bun's `tls`
 * fetch options, verifies the chain against the instance CA and the pinned fingerprint.
 */
export function mtlsFetch(_options: MtlsFetchOptions): typeof fetch {
  throw new Error("not implemented");
}

export interface ServerTlsInput {
  certificatePem: string;
  keyPem: string;
  caPem: string;
  /** CN a client certificate must carry, `control-plane:<instanceId>` (I23). */
  allowedClientSubject: string;
}

/** TLS options of the agent server: client certificate required and checked against the CA. */
export interface ServerTlsOptions {
  cert: string;
  key: string;
  ca: string;
  requestCert: true;
  rejectUnauthorized: true;
  /** True when a verified peer certificate carries the allowed subject. */
  isAllowedClient(peer: { subject?: { CN?: string | undefined } | undefined } | undefined): boolean;
}

export function serverTlsOptions(_input: ServerTlsInput): ServerTlsOptions {
  throw new Error("not implemented");
}
