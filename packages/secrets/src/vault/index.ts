import type {
  ResolvedSecret,
  SecretProvider,
  SecretProviderScope,
  SecretRef,
  VaultSettings,
} from "@neotamia/ntacorn-contracts";
import {
  baseUrl,
  checkStatus,
  createJsonClient,
  createTokenCache,
  leavesScope,
  notFound,
  record,
  requireScope,
  tested,
  unavailable,
  type JsonAnswer,
  type ProviderOptions,
} from "../support";

// Vault KV v2: a token, or an AppRole login (`POST /v1/auth/<mount>/login`, token cached for its
// lease), then `GET /v1/<mount>/data/<path>` of the binding. The ref key is `<field>` (at the
// binding's path) or `<sub/path>#<field>` (below it); `metadata.version` is the version, and a ref
// pinned to a version reads `?version=`. One read per path and version. `fetch` only (M5-C). Errors
// are SECRET_NOT_FOUND or SECRET_PROVIDER_UNAVAILABLE, never with a value or a credential in their
// message.

export type VaultScope = Extract<SecretProviderScope, { kind: "vault" }>;
export type VaultProviderOptions = ProviderOptions<VaultSettings, VaultScope>;

const KIND = "vault";
const DEFAULT_MOUNT = "secret";
const DEFAULT_APPROLE_MOUNT = "approle";

const trimSlashes = (path: string): string => path.replace(/^\/+|\/+$/g, "");
const encodePath = (path: string): string => path.split("/").filter(Boolean).map(encodeURIComponent).join("/");

/** The KV path and the field of a ref key, below the binding's path. */
function locate(scope: VaultScope, key: string): { path: string; field: string } {
  const at = key.lastIndexOf("#");
  const sub = at === -1 ? "" : trimSlashes(key.slice(0, at));
  const field = at === -1 ? key : key.slice(at + 1);
  if (!field || leavesScope(sub)) throw notFound(KIND, key);
  return { path: [trimSlashes(scope.path), sub].filter(Boolean).join("/"), field };
}

export function createVaultProvider(options: VaultProviderOptions): SecretProvider {
  const { settings } = options;
  const address = baseUrl(settings.address);
  const call = createJsonClient(KIND, options);
  const namespace: Record<string, string> = settings.namespace ? { "x-vault-namespace": settings.namespace } : {};
  const { auth } = settings;
  const tokens = createTokenCache(async signal => {
    if (auth.method === "token") return { token: auth.token, expiresInSeconds: 3600 };
    const mount = trimSlashes(auth.mount ?? DEFAULT_APPROLE_MOUNT);
    const answer = await call(`${address}/v1/auth/${encodePath(mount)}/login`, {
      method: "POST",
      headers: namespace,
      body: { role_id: auth.roleId, secret_id: auth.secretId },
      signal,
    });
    if (answer.status === 400) throw unavailable(KIND, "refused the credentials (AppRole login)");
    checkStatus(KIND, answer, "AppRole login");
    const login = record(record(answer.body)?.auth);
    if (typeof login?.client_token !== "string") throw unavailable(KIND, "gave no client token");
    const lease = typeof login.lease_duration === "number" && login.lease_duration > 0 ? login.lease_duration : 300;
    return { token: login.client_token, expiresInSeconds: lease };
  });

  /** A call with the token; an AppRole token Vault refuses is renewed once. */
  async function authorized(url: string, signal: AbortSignal | undefined): Promise<JsonAnswer> {
    const attempt = async () =>
      call(url, { headers: { ...namespace, "x-vault-token": await tokens.get(signal) }, signal });
    const answer = await attempt();
    if (answer.status !== 403 || auth.method === "token") return answer;
    tokens.clear();
    return attempt();
  }

  async function read(
    scope: VaultScope,
    path: string,
    version: string | undefined,
    key: string,
    signal: AbortSignal | undefined
  ): Promise<{ data: Record<string, unknown>; version: string | undefined }> {
    const mount = encodePath(trimSlashes(scope.mount ?? DEFAULT_MOUNT));
    const query = version === undefined ? "" : `?version=${encodeURIComponent(version)}`;
    const answer = await authorized(`${address}/v1/${mount}/data/${encodePath(path)}${query}`, signal);
    if (answer.status === 404) throw notFound(KIND, key);
    checkStatus(KIND, answer, "read");
    const payload = record(record(answer.body)?.data);
    const data = record(payload?.data);
    // A deleted or destroyed version has no data.
    if (!data) throw notFound(KIND, key);
    const metadata = record(payload?.metadata);
    const found = metadata?.version;
    return { data, version: typeof found === "number" || typeof found === "string" ? String(found) : undefined };
  }

  return {
    kind: KIND,
    async resolve(refs, ctx) {
      if (refs.length === 0) return [];
      const scope = await requireScope(KIND, options.scopeFor, ctx.environmentId);
      const reads = new Map<string, Promise<{ data: Record<string, unknown>; version: string | undefined }>>();
      const located = refs.map((ref: SecretRef) => ({ ref, ...locate(scope, ref.key) }));
      for (const entry of located) {
        const slot = JSON.stringify([entry.path, entry.ref.version ?? null]);
        if (!reads.has(slot)) reads.set(slot, read(scope, entry.path, entry.ref.version, entry.ref.key, ctx.signal));
      }
      // Promise.all observes every read, so a second failure is never an unhandled rejection.
      const done = new Map(
        await Promise.all([...reads].map(async ([slot, pending]) => [slot, await pending] as const))
      );
      return located.map((entry): ResolvedSecret => {
        const secret = done.get(JSON.stringify([entry.path, entry.ref.version ?? null]));
        const value = secret && Object.hasOwn(secret.data, entry.field) ? secret.data[entry.field] : undefined;
        if (typeof value !== "string") throw notFound(KIND, entry.ref.key);
        const resolved: ResolvedSecret = { ref: entry.ref, value };
        if (secret?.version) resolved.version = secret.version;
        return resolved;
      });
    },
    test: () =>
      tested(async () => {
        tokens.clear();
        const answer = await authorized(`${address}/v1/auth/token/lookup-self`, undefined);
        checkStatus(KIND, answer, "token check");
      }),
  };
}
