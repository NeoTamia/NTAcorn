import type {
  InfisicalSettings,
  ResolvedSecret,
  SecretProvider,
  SecretProviderScope,
  SecretRef,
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

// Infisical (NTA-33): Universal Auth login of the machine identity (`POST /api/v1/auth/universal-auth/login`,
// token cached until it expires), then `GET /api/v3/secrets/raw/<name>` with the workspace,
// environment and path of the binding. The ref key is `<name>` or `<sub/folder>/<name>`, below the
// binding's path; the secret version is Infisical's. `fetch` only (M5-C). Errors are SECRET_NOT_FOUND
// or SECRET_PROVIDER_UNAVAILABLE, never with a value or a credential in their message.

export type InfisicalScope = Extract<SecretProviderScope, { kind: "infisical" }>;
export type InfisicalProviderOptions = ProviderOptions<InfisicalSettings, InfisicalScope>;

const DEFAULT_SITE_URL = "https://app.infisical.com";
const KIND = "infisical";

/** The folder and the name of a ref key, below the binding's path. */
function locate(scope: InfisicalScope, key: string): { path: string; name: string } {
  if (leavesScope(key)) throw notFound(KIND, key);
  const parts = key.split("/").filter(Boolean);
  const name = parts.pop();
  if (!name) throw notFound(KIND, key);
  const root = (scope.path ?? "/").replace(/\/+$/, "");
  return { path: `${root}/${parts.join("/")}`.replace(/\/+$/, "") || "/", name };
}

export function createInfisicalProvider(options: InfisicalProviderOptions): SecretProvider {
  const { settings } = options;
  const site = baseUrl(settings.siteUrl ?? DEFAULT_SITE_URL);
  const call = createJsonClient(KIND, options);
  const tokens = createTokenCache(async signal => {
    const answer = await call(`${site}/api/v1/auth/universal-auth/login`, {
      method: "POST",
      body: { clientId: settings.clientId, clientSecret: settings.clientSecret },
      signal,
    });
    checkStatus(KIND, answer, "login");
    const body = record(answer.body);
    if (typeof body?.accessToken !== "string") throw unavailable(KIND, "gave no access token");
    return {
      token: body.accessToken,
      expiresInSeconds: typeof body.expiresIn === "number" ? body.expiresIn : undefined,
    };
  });

  /** A call with the access token, logging in again once when Infisical refuses a cached one. */
  async function authorized(url: string, signal: AbortSignal | undefined): Promise<JsonAnswer> {
    const attempt = async () => call(url, { headers: { authorization: `Bearer ${await tokens.get(signal)}` }, signal });
    const answer = await attempt();
    if (answer.status !== 401) return answer;
    tokens.clear();
    return attempt();
  }

  async function resolveOne(scope: InfisicalScope, ref: SecretRef, signal: AbortSignal | undefined) {
    const { path, name } = locate(scope, ref.key);
    const query = new URLSearchParams({
      workspaceId: scope.projectId,
      environment: scope.environment,
      secretPath: path,
      type: "shared",
      ...(ref.version === undefined ? {} : { version: ref.version }),
    });
    const answer = await authorized(`${site}/api/v3/secrets/raw/${encodeURIComponent(name)}?${query}`, signal);
    if (answer.status === 404) throw notFound(KIND, ref.key);
    checkStatus(KIND, answer, "read");
    const secret = record(record(answer.body)?.secret);
    if (typeof secret?.secretValue !== "string") throw unavailable(KIND, "gave an invalid secret");
    const version =
      typeof secret.version === "number" || typeof secret.version === "string" ? String(secret.version) : undefined;
    return { ref, value: secret.secretValue, ...(version ? { version } : {}) } satisfies ResolvedSecret;
  }

  return {
    kind: KIND,
    async resolve(refs, ctx) {
      if (refs.length === 0) return [];
      const scope = await requireScope(KIND, options.scopeFor, ctx.environmentId);
      const resolved: ResolvedSecret[] = [];
      // One after the other: Infisical rate limits machine identities.
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      for (const ref of refs) resolved.push(await resolveOne(scope, ref, ctx.signal));
      return resolved;
    },
    test: () =>
      tested(async () => {
        tokens.clear();
        await tokens.get();
      }),
  };
}
