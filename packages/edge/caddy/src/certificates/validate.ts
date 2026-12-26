import { X509Certificate, createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { err, ok, type Result } from "@neotamia/ntacorn-contracts";
import { formatDistinguishedName } from "../probe";

// Validation of an uploaded manual certificate (M5-L, rest of NTA-77) with node:crypto only: the
// PEMs parse, the key matches the leaf, the host is covered by a DNS subjectAltName (a wildcard
// covers exactly one label), the leaf and its chain are valid now, and each chain certificate
// issued the one before it. A pair that does not load would make Caddy refuse its whole
// configuration, so the agent checks the pair again before writing it.

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
const DN_MAX_LENGTH = 1000;
/** Caddy serves a chain of a handful of certificates; anything longer is not a TLS chain. */
const MAX_CHAIN = 10;

export interface ManualCertificatePems {
  /** The leaf, optionally followed by its chain. */
  certificatePem: string;
  /** The chain, when it is not in `certificatePem`. */
  chainPem?: string | undefined;
  keyPem: string;
}

export interface ValidatedCertificate {
  /** DNS subjectAltNames, lowercase. */
  hosts: string[];
  subject: string;
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  /** SHA-256 of the leaf's DER, lowercase hex. */
  fingerprint: string;
  /** Leaf then chain, re-encoded PEM: what Caddy loads. */
  certificatePem: string;
  /** PKCS#8 PEM. */
  keyPem: string;
}

export interface ValidationOptions {
  /** The host the certificate must cover. Absent: any host (the agent's check of a pair). */
  host?: string | undefined;
  now?: Date | undefined;
}

/** `CN=..., O=...` from the newline-separated form of X509Certificate. */
function distinguishedName(text: string): string {
  const fields: Record<string, string[]> = {};
  for (const line of text.split("\n")) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    (fields[line.slice(0, separator)] ??= []).push(line.slice(separator + 1));
  }
  return (formatDistinguishedName(fields) ?? "").slice(0, DN_MAX_LENGTH);
}

/** DNS names of the subjectAltName extension, lowercase. */
export function dnsNames(certificate: X509Certificate): string[] {
  const names = (certificate.subjectAltName ?? "")
    .split(",")
    .map(entry => entry.trim())
    .filter(entry => entry.startsWith("DNS:"))
    .map(entry => entry.slice("DNS:".length).toLowerCase());
  return [...new Set(names)];
}

/** RFC 6125: an exact name, or `*.<rest>` for exactly one label in front of `<rest>`. */
export function coversHost(names: readonly string[], host: string): boolean {
  const target = host.toLowerCase();
  return names.some(name => {
    if (name === target) return true;
    if (!name.startsWith("*.")) return false;
    const rest = name.slice(1);
    const label = target.slice(0, -rest.length);
    return target.endsWith(rest) && label.length > 0 && !label.includes(".");
  });
}

const day = (date: Date) => date.toISOString().slice(0, 10);

function parseCertificates(pem: string, what: string): Result<X509Certificate[], string> {
  const blocks = pem.match(PEM_CERTIFICATE) ?? [];
  const parsed: X509Certificate[] = [];
  for (const [index, block] of blocks.entries()) {
    try {
      parsed.push(new X509Certificate(block));
    } catch {
      return err(`Certificate ${index + 1} of the ${what} does not parse`);
    }
  }
  return ok(parsed);
}

function parseKey(pem: string): Result<KeyObject, string> {
  try {
    return ok(createPrivateKey({ key: pem, format: "pem" }));
  } catch {
    // An encrypted key needs a passphrase Caddy would not have either.
    return err("The private key does not parse: give an unencrypted PEM private key");
  }
}

/**
 * Checks an uploaded certificate, its chain and its key. The error is a reason safe to show: it
 * never repeats a PEM.
 */
export function validateManualCertificate(
  input: ManualCertificatePems,
  options: ValidationOptions = {}
): Result<ValidatedCertificate, string> {
  const now = options.now ?? new Date();
  const own = parseCertificates(input.certificatePem, "certificate");
  if (!own.ok) return own;
  const extra = parseCertificates(input.chainPem ?? "", "chain");
  if (!extra.ok) return extra;
  const [leaf, ...chain] = [...own.value, ...extra.value];
  if (!leaf) return err("The certificate is not a PEM certificate (-----BEGIN CERTIFICATE-----)");
  if (chain.length > MAX_CHAIN) return err(`The chain holds more than ${MAX_CHAIN} certificates`);

  const key = parseKey(input.keyPem);
  if (!key.ok) return key;
  if (!leaf.checkPrivateKey(key.value)) return err("The private key does not match the certificate");

  const notBefore = new Date(leaf.validFrom);
  const notAfter = new Date(leaf.validTo);
  if (now < notBefore) return err(`The certificate is not valid before ${day(notBefore)}`);
  if (now > notAfter) return err(`The certificate expired on ${day(notAfter)}`);

  const hosts = dnsNames(leaf);
  if (hosts.length === 0) return err("The certificate names no DNS host in its subjectAltName");
  if (options.host !== undefined && !coversHost(hosts, options.host))
    return err(`The certificate does not cover ${options.host} (it covers ${hosts.slice(0, 5).join(", ")})`);

  const issued = [leaf, ...chain];
  for (let index = 1; index < issued.length; index += 1) {
    const child = issued[index - 1] as X509Certificate;
    const parent = issued[index] as X509Certificate;
    if (!child.checkIssued(parent) || !child.verify(parent.publicKey))
      return err(`Certificate ${index + 1} of the chain did not issue certificate ${index}`);
    if (now > new Date(parent.validTo)) return err(`Certificate ${index + 1} of the chain has expired`);
  }

  return ok({
    hosts,
    subject: distinguishedName(leaf.subject),
    issuer: distinguishedName(leaf.issuer),
    notBefore,
    notAfter,
    fingerprint: createHash("sha256").update(leaf.raw).digest("hex"),
    certificatePem: issued.map(certificate => certificate.toString().trim()).join("\n") + "\n",
    keyPem: key.value.export({ type: "pkcs8", format: "pem" }).toString(),
  });
}
