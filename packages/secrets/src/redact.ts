import { SECRET_REDACTION_MASK, SECRET_REDACTION_MIN_LENGTH } from "@neotamia/ntacorn-contracts";

// Redaction of the resolved secrets in every log line, build and runtime (M5-D), shared by the API
// (build logs, the LocalAgent) and the agent (file logs and forwarding): each value of at least
// SECRET_REDACTION_MIN_LENGTH characters, and its base64 and URL-encoded forms, becomes
// SECRET_REDACTION_MASK. Pure and synchronous, so a log sink can call it on each line.

export interface Redactor {
  redact(line: string): string;
  /** How many values it masks (their variants excluded), for tests and logs. */
  readonly size: number;
}

/** A redactor that masks nothing: what a deployment without secrets gets. */
export const NO_REDACTION: Redactor = { redact: line => line, size: 0 };

const escape = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The forms a value can take in a log line: as is, base64 (standard and URL-safe) and URL-encoded. */
function variantsOf(value: string): string[] {
  const base64 = Buffer.from(value, "utf8").toString("base64");
  const unpadded = base64.replace(/=+$/, "");
  const urlSafe = unpadded.replaceAll("+", "-").replaceAll("/", "_");
  const encoded = encodeURIComponent(value);
  return [value, base64, unpadded, urlSafe, encoded, encoded.replaceAll("%20", "+")];
}

/**
 * Masks `values` in log lines (M5-D). A multi-line value (a PEM key) also masks each of its lines,
 * since a log line never holds more than one of them. Values shorter than the minimum are ignored:
 * masking `admin` or `true` everywhere would hide more than it protects.
 */
export function createRedactor(values: readonly string[], minLength = SECRET_REDACTION_MIN_LENGTH): Redactor {
  const secrets = new Set<string>();
  for (const value of values) {
    if (value.length >= minLength) secrets.add(value);
    if (value.includes("\n"))
      for (const line of value.split(/\r?\n/)) if (line.trim().length >= minLength) secrets.add(line.trim());
  }
  if (secrets.size === 0) return NO_REDACTION;
  const patterns = new Set<string>();
  for (const secret of secrets)
    for (const variant of variantsOf(secret)) if (variant.length >= minLength) patterns.add(variant);
  // Longest first: at one position the alternation takes the first branch that matches, so a value
  // never leaves the tail of a longer one (its base64 form, a longer secret) in clear.
  const pattern = new RegExp(
    [...patterns]
      .toSorted((a, b) => b.length - a.length)
      .map(escape)
      .join("|"),
    "g"
  );
  return {
    size: new Set(values.filter(value => value.length >= minLength)).size,
    redact: line => line.replace(pattern, SECRET_REDACTION_MASK),
  };
}
