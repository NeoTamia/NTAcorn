import { isIP } from "node:net";
import { AcornError } from "@neotamia/ntacorn-contracts";

// Fixed-window rate limit of the public routes NTAcorn serves itself (bootstrap, device flow), and
// the client address it keys on. Better Auth limits its own routes (sign-in, sign-up, second
// factor). In memory: one API process serves an instance, and a restart only resets the windows.

export interface RateLimitRule {
  /** Window, in seconds. */
  window: number;
  max: number;
}

export interface RateLimiter {
  /** Counts one attempt for `key`; throws RATE_LIMITED past the rule's maximum in the window. */
  consume(key: string, rule: RateLimitRule): void;
}

export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { startedAt: number; count: number }>();
  return {
    consume(key, rule) {
      const at = now();
      const windowMs = rule.window * 1_000;
      // Drop the windows that ended, so keys of past clients do not accumulate.
      if (windows.size > 10_000)
        for (const [entry, state] of windows) if (at - state.startedAt >= windowMs) windows.delete(entry);
      const state = windows.get(key);
      if (!state || at - state.startedAt >= windowMs) {
        windows.set(key, { startedAt: at, count: 1 });
        return;
      }
      state.count += 1;
      if (state.count > rule.max) {
        const retryAfter = Math.ceil((state.startedAt + windowMs - at) / 1_000);
        throw new AcornError("RATE_LIMITED", "Too many attempts, try again later", { retryAfter });
      }
    },
  };
}

/** An address as bytes (4 for IPv4, 16 for IPv6), IPv4-mapped IPv6 as IPv4. */
function addressBytes(address: string): number[] | undefined {
  const plain = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  const kind = isIP(plain);
  if (kind === 4) return plain.split(".").map(Number);
  if (kind !== 6) return undefined;
  const [head = "", tail = ""] = plain.split("::");
  const groups = (part: string) => (part ? part.split(":") : []);
  let left = groups(head);
  let right = groups(tail);
  // A trailing dotted IPv4 counts for two groups.
  const last = (plain.includes("::") ? right : left).at(-1);
  if (last?.includes(".")) {
    const [a = 0, b = 0, c = 0, d = 0] = last.split(".").map(Number);
    const replace = [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
    if (plain.includes("::")) right = [...right.slice(0, -1), ...replace];
    else left = [...left.slice(0, -1), ...replace];
  }
  const missing = plain.includes("::") ? 8 - left.length - right.length : 0;
  const all = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  return all.flatMap(group => {
    const value = Number.parseInt(group || "0", 16);
    return [value >> 8, value & 0xff];
  });
}

/** The address in its usual text form (IPv4-mapped IPv6 as IPv4), or undefined if it is not one. */
export function normalizeAddress(address: string | undefined): string | undefined {
  const trimmed = address?.trim().replace(/^\[(.*)\]$/, "$1");
  if (!trimmed) return undefined;
  const plain = trimmed.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  return isIP(plain) ? plain : undefined;
}

/**
 * ACORN_TRUSTED_PROXIES: addresses or CIDR ranges (`10.0.0.0/8`, `fd00::/8`, `172.18.0.2`) of the
 * proxies whose X-Forwarded-For is believed. Throws on an invalid entry.
 */
export function proxyMatcher(entries: string[]): (address: string) => boolean {
  const ranges = entries.map(entry => {
    const [base = "", bitsText] = entry.split("/");
    const bytes = addressBytes(base);
    const bits = bitsText === undefined ? (bytes?.length ?? 0) * 8 : Number(bitsText);
    if (!bytes || !Number.isInteger(bits) || bits < 0 || bits > bytes.length * 8)
      throw new Error(`ACORN_TRUSTED_PROXIES: ${entry} is not an address or CIDR range`);
    return { bytes, bits };
  });
  return address => {
    const bytes = addressBytes(address);
    if (!bytes) return false;
    return ranges.some(range => {
      if (range.bytes.length !== bytes.length) return false;
      for (let bit = 0; bit < range.bits; bit += 1) {
        const index = bit >> 3;
        const mask = 0x80 >> (bit & 7);
        if (((range.bytes[index] ?? 0) & mask) !== ((bytes[index] ?? 0) & mask)) return false;
      }
      return true;
    });
  };
}

const trustNoProxy = () => false;

/**
 * The client address of a request. X-Forwarded-For is read only when the socket peer is a trusted
 * proxy (acorn-caddy, ACORN_TRUSTED_PROXIES), from the right, skipping the trusted hops; anyone
 * else could write it. A request without a socket address was built in the process (app.handle,
 * tests) and its header is taken as is. Never logged.
 */
export function clientAddress(
  request: Request,
  socketAddress?: string | undefined,
  trusted: (address: string) => boolean = trustNoProxy
): string {
  const hops = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map(hop => normalizeAddress(hop))
    .filter((hop): hop is string => hop !== undefined);
  const socket = normalizeAddress(socketAddress);
  if (!socket) return hops[0] ?? "unknown";
  if (!trusted(socket)) return socket;
  for (const hop of hops.toReversed()) if (!trusted(hop)) return hop;
  return hops[0] ?? socket;
}
