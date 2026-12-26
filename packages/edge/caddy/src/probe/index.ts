import { checkServerIdentity, connect, type PeerCertificate } from "node:tls";
import type { CertificateProbeResult } from "@neotamia/ntacorn-contracts";

// Certificate probes (NTA-84, M2-G): one TLS handshake with SNI per host against the edge's HTTPS
// listener, reading what a client would get. No access to the Caddy data volume and no Caddy module:
// what the edge serves is the truth. The chain is not verified on purpose, since `tls internal` and
// staging issuers are valid states to report; the certificate must still cover the host.

export interface CertificateProberOptions {
  /** Address of the edge's HTTPS listener: `acorn-caddy` on the platform network, 127.0.0.1 in tests. */
  host: string;
  /** Its port. Default 443. */
  port?: number | undefined;
  /** Budget of one handshake. Default 5 seconds. */
  timeoutMs?: number | undefined;
  /** Handshakes run at the same time. Default 8. */
  concurrency?: number | undefined;
  /** Clock of `checkedAt` (tests). */
  now?: (() => Date) | undefined;
}

export interface CertificateProber {
  /** One result per host, in the order of `hosts`. Never throws: an unreachable edge is `failed`. */
  probe(hosts: string[]): Promise<CertificateProbeResult[]>;
}

const DEFAULT_PORT = 443;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_CONCURRENCY = 8;
const ISSUER_MAX_LENGTH = 1000;

/** What one handshake saw, before it becomes a probe result. */
type Observation =
  | { kind: "certificate"; certificate: PeerCertificate }
  | { kind: "no-certificate" }
  | { kind: "unreachable" }
  | { kind: "timeout" };

/** `O=..., CN=...` of the issuer, the fields a human reads, in a stable order. */
export function formatIssuer(issuer: PeerCertificate["issuer"] | undefined): string | undefined {
  // A Certificate is a record of distinguished name fields, some of them repeated.
  return issuer
    ? formatDistinguishedName(issuer as unknown as Record<string, string | string[] | undefined>)
    : undefined;
}

/** `CN=..., O=...` of any distinguished name record (manual certificates use it too). */
export function formatDistinguishedName(fields: Record<string, string | string[] | undefined>): string | undefined {
  const entries = Object.entries(fields)
    .filter((entry): entry is [string, string | string[]] => entry[1] !== undefined)
    .toSorted(([a], [b]) => fieldRank(a) - fieldRank(b) || a.localeCompare(b))
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join("+") : value}`);
  return entries.length > 0 ? entries.join(", ").slice(0, ISSUER_MAX_LENGTH) : undefined;
}

function fieldRank(key: string): number {
  const order = ["CN", "O", "OU", "C"];
  const index = order.indexOf(key);
  return index === -1 ? order.length : index;
}

/** Maps a handshake observation to the probe result of `host` (pure, tested on its own). */
export function probeResultOf(host: string, observation: Observation, checkedAt: Date): CertificateProbeResult {
  const base = { host, checkedAt: checkedAt.toISOString() };
  switch (observation.kind) {
    case "unreachable":
      return { ...base, state: "failed", message: "The edge did not accept the TLS connection" };
    case "timeout":
      return { ...base, state: "failed", message: "The TLS handshake with the edge timed out" };
    case "no-certificate":
      // Caddy aborts the handshake for a name it holds no certificate for: issuance has not
      // completed yet (or the route is not loaded yet).
      return { ...base, state: "pending", message: "The edge serves no certificate for this host yet" };
    case "certificate": {
      const { certificate } = observation;
      const issuer = formatIssuer(certificate.issuer);
      const notAfter = Date.parse(certificate.valid_to);
      const details = {
        ...(issuer ? { issuer } : {}),
        ...(Number.isNaN(notAfter) ? {} : { notAfter: new Date(notAfter).toISOString() }),
      };
      if (checkServerIdentity(host, certificate) !== undefined)
        return { ...base, state: "failed", ...details, message: "The served certificate does not cover this host" };
      // An expired certificate is still `active`: certificateStatusOf turns it into `expired`.
      return { ...base, state: "active", ...details };
    }
  }
}

/** One handshake with SNI `servername` against host:port. */
export function observe(
  target: { host: string; port: number },
  servername: string,
  timeoutMs: number
): Promise<Observation> {
  return new Promise(resolve => {
    let settled = false;
    const socket = connect({
      host: target.host,
      port: target.port,
      servername,
      // The probe reports what is served, trusted or not; checkServerIdentity covers the host.
      rejectUnauthorized: false,
    });
    const finish = (observation: Observation) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(observation);
    };
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    let connected = false;
    socket.once("connect", () => {
      connected = true;
    });
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate();
      finish(
        certificate && Object.keys(certificate).length > 0
          ? { kind: "certificate", certificate }
          : { kind: "no-certificate" }
      );
    });
    // Raw TLS errors are never reported. Without a TCP connection the edge is unreachable; a
    // handshake it accepted then aborted (TLS alert or close) means it holds no certificate for
    // the name.
    const aborted = () => finish(connected ? { kind: "no-certificate" } : { kind: "unreachable" });
    socket.once("error", aborted);
    socket.once("close", aborted);
  });
}

/** Runs `task` over `items` with at most `limit` at a time, keeping the order of the results. */
async function mapLimited<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      // oxlint-disable-next-line no-await-in-loop -- each worker handles its items one after another
      results[index] = await task(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Prober of one edge listener (M2-G). The agent probes its own edge; the LocalAgent can too. */
export function createCertificateProber(options: CertificateProberOptions): CertificateProber {
  const target = { host: options.host, port: options.port ?? DEFAULT_PORT };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const now = options.now ?? (() => new Date());
  return {
    probe: hosts =>
      mapLimited(hosts, concurrency, async host => probeResultOf(host, await observe(target, host, timeoutMs), now())),
  };
}
