import { isIP } from "node:net";
import { AcornError } from "@neotamia/ntacorn-contracts";

// Subjects and subject alternative names reach openssl as command-line values (`-subj`, extension
// files): they are checked against a narrow alphabet first, so no value can inject another field,
// another extension or another relative distinguished name.

/** CN of the transport (`agent:<slug>`, `control-plane:<instanceId>`, the CA name). At most 64 characters (X.520). */
const SUBJECT = /^[A-Za-z0-9]([A-Za-z0-9:._@ -]{0,62}[A-Za-z0-9])?$/;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function assertSubject(subject: string): string {
  if (!SUBJECT.test(subject))
    throw new AcornError("VALIDATION_ERROR", "A certificate subject is 1 to 64 letters, digits, spaces or : . _ @ -");
  return subject;
}

/** `-subj` value of a subject that passed assertSubject. */
export const subjectArg = (subject: string): string => `/CN=${assertSubject(subject)}`;

/** True for a DNS name of one or more labels (`localhost` included), without wildcard. */
export function isDnsName(value: string): boolean {
  return value.length > 0 && value.length <= 253 && value.split(".").every(label => DNS_LABEL.test(label));
}

/** `DNS:` or `IP:` entry of a subjectAltName extension. Names are lowercased. */
export function sanEntry(value: string): string {
  const host = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  if (isIP(host) !== 0) return `IP:${host}`;
  const name = host.toLowerCase();
  if (!isDnsName(name))
    throw new AcornError("VALIDATION_ERROR", "A subject alternative name is a DNS name or an IP address");
  return `DNS:${name}`;
}

/** subjectAltName value for these names, duplicates removed. */
export function subjectAltName(sans: readonly string[]): string {
  return [...new Set(sans.map(sanEntry))].join(",");
}

/** SAN an agent certificate needs for its endpoint: the URL host, without brackets for IPv6. */
export function endpointSan(endpoint: string): string {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    throw new AcornError("VALIDATION_ERROR", "The agent endpoint is not a URL");
  }
  const value = host.startsWith("[") ? host.slice(1, -1) : host;
  sanEntry(value);
  return value;
}
