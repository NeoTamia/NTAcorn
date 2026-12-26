import { SECRET_REDACTION_MASK, SECRET_REDACTION_MIN_LENGTH } from "@neotamia/ntacorn-contracts";

// Redaction of the resolved secrets in every log line, build and runtime (M5-D), shared by the API
// (build logs, the LocalAgent) and the agent (file logs and forwarding): each value of at least
// SECRET_REDACTION_MIN_LENGTH characters, and its JSON-escaped, base64 and URL-encoded forms,
// becomes SECRET_REDACTION_MASK. Pure and synchronous, so a log sink can call it on each line.

export interface Redactor {
  redact(line: string): string;
  /** How many values it masks (their variants excluded), for tests and logs. */
  readonly size: number;
}

/** A redactor that masks nothing: what a deployment without secrets gets. */
export const NO_REDACTION: Redactor = { redact: line => line, size: 0 };

const escape = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The base64 characters that only `bytes` decide when they start `offset` (0, 1 or 2) bytes into a
 * 3-byte group and anything may follow: a secret inside a longer encoded text, such as the
 * `user:password` of a Basic header (security review L7). Standard and URL-safe alphabets.
 */
function base64Cores(bytes: Buffer): string[] {
  const cores: string[] = [];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    // The characters mixing the padding bytes before, or whatever follows, are dropped.
    const start = [0, 2, 3][offset] ?? 0;
    const end = Math.floor(((offset + bytes.length) * 8) / 6);
    const core = encoded.slice(start, end);
    cores.push(core, core.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return cores;
}

/**
 * The forms a value can take in a log line: as is, JSON-escaped, base64 (standard and URL-safe,
 * aligned or not) and URL-encoded (upper and lower case hexadecimal).
 */
function variantsOf(value: string): string[] {
  const base64 = Buffer.from(value, "utf8").toString("base64");
  const unpadded = base64.replace(/=+$/, "");
  const urlSafe = unpadded.replaceAll("+", "-").replaceAll("/", "_");
  const encoded = encodeURIComponent(value);
  const lower = encoded.replaceAll(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    base64,
    unpadded,
    urlSafe,
    ...base64Cores(Buffer.from(value, "utf8")),
    encoded,
    encoded.replaceAll("%20", "+"),
    lower,
    lower.replaceAll("%20", "+"),
  ];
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
