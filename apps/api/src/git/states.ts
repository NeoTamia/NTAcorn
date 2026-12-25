import { RedisClient } from "bun";

// Single-use `state` of the manifest flow (spec M3 4, deviation 67): POST /git/github/app/manifest
// issues it, GET /git/github/app/callback spends it. The browser reaching the callback carries no
// admin token, so the state is what authenticates it. Only its SHA-256 is kept, one hour at most.

/** How long a manifest state stays valid: GitHub's manifest codes live one hour too. */
export const MANIFEST_STATE_TTL_MS = 3_600_000;

export interface ManifestStateStore {
  /** A fresh random state, valid `ttlMs`. */
  issue(ttlMs?: number): Promise<{ state: string; expiresAt: Date }>;
  /** True once for a state issued and not expired; it is spent at the same time. */
  take(state: string): Promise<boolean>;
  close(): void;
}

const hash = (state: string) => new Bun.CryptoHasher("sha256").update(state).digest("hex");
const randomState = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

/** Redis: SET with PX, then GETDEL, which spends it atomically across API instances. */
export function createRedisManifestStateStore(url: string, options: { prefix?: string } = {}): ManifestStateStore {
  const prefix = `${options.prefix ?? "acorn"}:git:manifest-state:`;
  const redis = new RedisClient(url);
  return {
    async issue(ttlMs = MANIFEST_STATE_TTL_MS) {
      const state = randomState();
      await redis.send("SET", [`${prefix}${hash(state)}`, "1", "PX", String(ttlMs)]);
      return { state, expiresAt: new Date(Date.now() + ttlMs) };
    },
    async take(state) {
      return (await redis.send("GETDEL", [`${prefix}${hash(state)}`])) !== null;
    },
    close() {
      redis.close();
    },
  };
}

/** In-process, for an API without Redis and for tests. */
export function createMemoryManifestStateStore(): ManifestStateStore {
  const states = new Map<string, number>();
  return {
    async issue(ttlMs = MANIFEST_STATE_TTL_MS) {
      const state = randomState();
      const expiresAt = Date.now() + ttlMs;
      states.set(hash(state), expiresAt);
      return { state, expiresAt: new Date(expiresAt) };
    },
    async take(state) {
      const key = hash(state);
      const expiresAt = states.get(key);
      states.delete(key);
      return expiresAt !== undefined && expiresAt > Date.now();
    },
    close() {
      states.clear();
    },
  };
}
