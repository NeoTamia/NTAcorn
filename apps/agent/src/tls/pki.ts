import { X509Certificate, createPrivateKey } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcornError } from "@neotamia/ntacorn-contracts";

// Provisional PKI of the agent, until lot L merges `@neotamia/ntacorn-transport-mtls`: `createCsr`,
// `inspectCertificate` and `serverTlsOptions` keep the signatures of its stubs, so switching is an
// import change in this file's callers (tls/index.ts). The openssl CLI makes keys and CSRs (no
// dependency, M2-C); node:crypto reads certificates.

export interface CsrOptions {
  /** CN, `agent:<slug>` for an agent (agentSubject). */
  subject: string;
  /** DNS names or IP addresses, the host of the agent endpoint. */
  sans: string[];
  openssl?: string | undefined;
}

export interface CertificateInfo {
  subject: string;
  sans: string[];
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  /** SHA-256 of the DER encoding, lowercase hex (CertificateAuthority.fingerprint). */
  fingerprint: string;
}

export interface ServerTlsInput {
  certificatePem: string;
  keyPem: string;
  caPem: string;
  /** CN a client certificate must carry, `control-plane:<instanceId>` (I23). */
  allowedClientSubject: string;
}

export interface ServerTlsOptions {
  cert: string;
  key: string;
  ca: string;
  requestCert: true;
  rejectUnauthorized: true;
  /** True when a verified peer certificate carries the allowed subject. */
  isAllowedClient(peer: { subject?: { CN?: string | undefined } | undefined } | undefined): boolean;
}

/** A subject or SAN that cannot break out of openssl's `-subj` and `-addext` syntax. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9.:_*-]{0,252}$/;

async function openssl(binary: string, args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn([binary, ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  // openssl output may echo key material: it is never read nor logged.
  if ((await child.exited) !== 0) throw new AcornError("INTERNAL_ERROR", "openssl could not create the key or CSR");
}

/** A fresh ECDSA P-256 key and its CSR. The key never leaves the node. */
export async function createCsr(options: CsrOptions): Promise<{ csrPem: string; keyPem: string }> {
  if (!SAFE_NAME.test(options.subject)) throw new AcornError("VALIDATION_ERROR", "The CSR subject is not valid");
  if (options.sans.length === 0 || options.sans.some(san => !SAFE_NAME.test(san)))
    throw new AcornError("VALIDATION_ERROR", "The CSR names are not valid");
  const binary = options.openssl ?? "openssl";
  const dir = await mkdtemp(join(tmpdir(), "acorn-csr-"));
  try {
    await chmod(dir, 0o700);
    await openssl(
      binary,
      ["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "key.pem"],
      dir
    );
    await chmod(join(dir, "key.pem"), 0o600);
    const san = options.sans.map(entry => (isIP(entry) ? `IP:${entry}` : `DNS:${entry}`)).join(",");
    await openssl(
      binary,
      [
        "req",
        "-new",
        "-key",
        "key.pem",
        "-subj",
        `/CN=${options.subject}`,
        "-addext",
        `subjectAltName=${san}`,
        "-out",
        "csr.pem",
      ],
      dir
    );
    const [csrPem, keyPem] = await Promise.all([
      Bun.file(join(dir, "csr.pem")).text(),
      Bun.file(join(dir, "key.pem")).text(),
    ]);
    return { csrPem, keyPem };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function parseX509(certificatePem: string): X509Certificate {
  try {
    return new X509Certificate(certificatePem);
  } catch {
    throw new AcornError("VALIDATION_ERROR", "The certificate is not a valid PEM certificate");
  }
}

/** The CN of a distinguished name as node:crypto prints it (`CN=...`, one field per line). */
function commonName(name: string): string {
  return /^CN=(.*)$/m.exec(name)?.[1] ?? "";
}

/** Parses a PEM certificate. Throws AcornError VALIDATION_ERROR on anything else. */
export function inspectCertificate(certificatePem: string): CertificateInfo {
  const certificate = parseX509(certificatePem);
  const sans = (certificate.subjectAltName ?? "")
    .split(", ")
    .map(entry => entry.replace(/^(DNS|IP Address):/, ""))
    .filter(Boolean);
  return {
    subject: commonName(certificate.subject),
    sans,
    issuer: commonName(certificate.issuer),
    notBefore: new Date(certificate.validFrom),
    notAfter: new Date(certificate.validTo),
    fingerprint: certificate.fingerprint256.replaceAll(":", "").toLowerCase(),
  };
}

/** True when the certificate holds the public half of the key. */
export function certificateMatchesKey(certificatePem: string, keyPem: string): boolean {
  try {
    return parseX509(certificatePem).checkPrivateKey(createPrivateKey(keyPem));
  } catch {
    return false;
  }
}

/** True when `caPem` issued and signed the certificate. */
export function isIssuedBy(certificatePem: string, caPem: string): boolean {
  try {
    const certificate = parseX509(certificatePem);
    const ca = parseX509(caPem);
    return certificate.checkIssued(ca) && certificate.verify(ca.publicKey);
  } catch {
    return false;
  }
}

/** TLS options of the agent server: client certificate required and checked against the CA. */
export function serverTlsOptions(input: ServerTlsInput): ServerTlsOptions {
  return {
    cert: input.certificatePem,
    key: input.keyPem,
    ca: input.caPem,
    requestCert: true,
    rejectUnauthorized: true,
    isAllowedClient: peer => peer?.subject?.CN === input.allowedClientSubject,
  };
}
