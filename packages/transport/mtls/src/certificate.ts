import { X509Certificate, createPrivateKey, type KeyObject } from "node:crypto";
import { AcornError } from "@neotamia/ntacorn-contracts";

// Reading certificates needs no openssl process: node:crypto parses X.509 in Bun.

const FINGERPRINT = /^[0-9a-f]{64}$/;

/** What the transport reads from a certificate. */
export interface CertificateInfo {
  /** CN of the subject, or the whole distinguished name when it has no CN. */
  subject: string;
  /** DNS names and IP addresses of the subjectAltName extension. */
  sans: string[];
  /** CN of the issuer, or its whole distinguished name. */
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  /** SHA-256 of the DER encoding, lowercase hex (CertificateAuthority.fingerprint). */
  fingerprint: string;
  /** True for a CA certificate (basicConstraints CA:TRUE). */
  isCa: boolean;
}

/** Parses the first certificate of a PEM. Throws AcornError VALIDATION_ERROR on anything else. */
export function parseCertificate(certificatePem: string): X509Certificate {
  if (!certificatePem.includes("-----BEGIN CERTIFICATE-----"))
    throw new AcornError("VALIDATION_ERROR", "Not a PEM certificate");
  try {
    return new X509Certificate(certificatePem);
  } catch {
    throw new AcornError("VALIDATION_ERROR", "Not a PEM certificate");
  }
}

/** Parses a PEM private key. Throws AcornError VALIDATION_ERROR on anything else. */
export function parsePrivateKey(keyPem: string): KeyObject {
  try {
    return createPrivateKey(keyPem);
  } catch {
    throw new AcornError("VALIDATION_ERROR", "Not a PEM private key");
  }
}

/** `CN=a\nO=b` (node:crypto's format): the CN when there is one. */
function commonName(distinguishedName: string): string {
  const line = distinguishedName.split("\n").find(entry => entry.startsWith("CN="));
  return line ? line.slice(3) : distinguishedName;
}

/** `DNS:a, IP Address:1.2.3.4` to `["a", "1.2.3.4"]`. Other entry kinds are left out. */
export function parseSubjectAltName(value: string | undefined): string[] {
  if (!value) return [];
  const names: string[] = [];
  for (const entry of value.split(", ")) {
    if (entry.startsWith("DNS:")) names.push(entry.slice(4));
    else if (entry.startsWith("IP Address:")) names.push(entry.slice(11));
  }
  return names;
}

/** `AB:CD:...` (any case) or plain hex to the lowercase hex of CertificateFingerprintSchema. */
export function normalizeFingerprint(value: string): string {
  const hex = value.replaceAll(":", "").toLowerCase();
  if (!FINGERPRINT.test(hex)) throw new AcornError("VALIDATION_ERROR", "A fingerprint is the SHA-256 hex of a DER");
  return hex;
}

/** SHA-256 of the certificate's DER encoding, lowercase hex. */
export function certificateFingerprint(certificatePem: string): string {
  return normalizeFingerprint(parseCertificate(certificatePem).fingerprint256);
}

export function inspectCertificate(certificatePem: string): CertificateInfo {
  const certificate = parseCertificate(certificatePem);
  return {
    subject: commonName(certificate.subject),
    sans: parseSubjectAltName(certificate.subjectAltName),
    issuer: commonName(certificate.issuer),
    notBefore: new Date(certificate.validFrom),
    notAfter: new Date(certificate.validTo),
    fingerprint: normalizeFingerprint(certificate.fingerprint256),
    isCa: certificate.ca,
  };
}

/** True when the private key is the one the certificate certifies. */
export function certificateMatchesKey(certificatePem: string, keyPem: string): boolean {
  return parseCertificate(certificatePem).checkPrivateKey(parsePrivateKey(keyPem));
}

/** True when `caPem` issued and signed the certificate (one level, as the instance CA does). */
export function isIssuedBy(certificatePem: string, caPem: string): boolean {
  const certificate = parseCertificate(certificatePem);
  const ca = parseCertificate(caPem);
  return certificate.checkIssued(ca) && certificate.verify(ca.publicKey);
}
