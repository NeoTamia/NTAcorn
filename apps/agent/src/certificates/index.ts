import type { CertificateProbeResult } from "@neotamia/ntacorn-contracts";

// Certificate probes (NTA-84, M2-G, lot K): a TLS handshake with SNI per host against the local edge
// (node:tls, getPeerCertificate). What a client sees is the truth; no access to the Caddy volume.

export interface CertificateProberOptions {
  /** Address and port of the edge's HTTPS listener. */
  host: string;
  port: number;
  /** Handshake timeout. */
  timeoutMs?: number | undefined;
}

export interface CertificateProber {
  probe(hosts: string[]): Promise<CertificateProbeResult[]>;
}

export function createCertificateProber(_options: CertificateProberOptions): CertificateProber {
  throw new Error("not implemented");
}
