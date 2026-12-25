import type { DeploymentSpec } from "@neotamia/ntacorn-contracts";
import { compareStrings, isRecord } from "./tree";

/**
 * Canonical form of a JSON value: object keys sorted by code unit (as in RFC 8785), keys holding
 * undefined dropped, arrays kept in order. Throws on values JSON cannot represent, so that two
 * different inputs never collapse into the same text.
 */
export function canonicalize<T>(value: T): T {
  return canonicalValue(value, "") as T;
}

function canonicalValue(value: unknown, path: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`Non-finite number at ${path || "/"}`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => canonicalValue(item, `${path}/${index}`));
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .toSorted(compareStrings)
      .map(key => [key, canonicalValue(value[key], `${path}/${key}`)] as const);
    return Object.fromEntries(entries);
  }
  throw new TypeError(`Unsupported ${typeof value} at ${path || "/"}`);
}

/** JSON text of the canonical form: the same value always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/**
 * SHA-256 of the canonical JSON of the spec, lowercase hex. Canonicalizing here (and not only in
 * deriveDeploymentSpec) keeps the hash stable for a spec read back from JSONB, which reorders keys.
 */
export function specHash(spec: DeploymentSpec): string {
  return new Bun.CryptoHasher("sha256").update(canonicalJson(spec)).digest("hex");
}
