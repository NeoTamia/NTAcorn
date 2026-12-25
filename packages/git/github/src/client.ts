import {
  AcornError,
  type ErrorCode,
  type GitAppCredentials,
  type GitCloneCredential,
} from "@neotamia/ntacorn-contracts";
import { importAppPrivateKey, signAppJwt } from "./jwt";

// REST client of the GitHub App (spec M3 5): plain fetch (M3-B), the media type and API version
// headers, retries of 429 and 5xx answers that honour Retry-After and the rate limit headers under a
// ceiling, the App JWT and installation tokens cached in memory. Errors are AcornError whose message
// holds the method, the path and the status only: never a token, a key nor a response body.

export const GITHUB_API_URL = "https://api.github.com";
export const GITHUB_WEB_URL = "https://github.com";
/** REST API version sent as X-GitHub-Api-Version. */
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_MEDIA_TYPE = "application/vnd.github+json";
/** Installation tokens are minted again this long before they expire (they live one hour). */
export const INSTALLATION_TOKEN_REFRESH_MS = 5 * 60_000;
/** The cached App JWT is signed again this long before its `exp`. */
const APP_JWT_REFRESH_MS = 60_000;
const DEFAULT_RETRIES = 3;
/** Longest wait the client accepts before a retry (Retry-After or rate limit reset). */
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
/** First backoff delay without any header, doubled on each attempt. */
const BACKOFF_MS = 1000;
const USER_AGENT = "NTAcorn";

/** Base URLs. The fake GitHub of test-utils serves both on one origin. */
export interface GitHubEndpoints {
  /** REST API. Default https://api.github.com. */
  apiUrl?: string | undefined;
  /** Web pages (App creation from a manifest). Default https://github.com. */
  webUrl?: string | undefined;
}

/** How a request authenticates: the App JWT, an installation token, or nothing. */
export type GitHubAuth = { kind: "app" } | { kind: "installation"; installationId: number } | { kind: "none" };

export interface GitHubRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Path below apiUrl, `/repos/{owner}/{repo}` already filled (and its segments encoded). */
  path: string;
  auth: GitHubAuth;
  query?: Record<string, string> | undefined;
  body?: unknown;
}

export interface GitHubResponse<T> {
  status: number;
  data: T;
  headers: Headers;
}

export interface GitHubClientOptions extends GitHubEndpoints {
  /** Signs the App JWT and mints installation tokens. Null: GIT_APP_NOT_CONFIGURED. */
  credentials: () => Promise<GitAppCredentials | null>;
  /** Retries of a 429 or 5xx answer (or a network error), honouring Retry-After. Default 3. */
  retries?: number | undefined;
  /** Ceiling of one wait between retries. A longer Retry-After fails at once. Default 60 s. */
  maxRetryDelayMs?: number | undefined;
  /** Tests replace the delay between retries. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  fetch?: typeof fetch | undefined;
  now?: (() => Date) | undefined;
}

/** Narrows an installation token (https://docs.github.com/rest/apps/apps#create-an-installation-access-token-for-an-app). */
export interface InstallationTokenScope {
  repositoryIds?: number[] | undefined;
  permissions?: Record<string, "read" | "write"> | undefined;
}

/** REST client with retries (spec M3 5). Errors are AcornError without token nor raw body. */
export interface GitHubClient {
  request<T>(request: GitHubRequest): Promise<GitHubResponse<T>>;
  /**
   * Installation token, cached until 5 minutes before it expires. A scope gives a narrower token,
   * cached apart. REPOSITORY_NOT_ACCESSIBLE when the installation is gone, suspended or does not
   * cover the scope's repositories.
   */
  installationToken(installationId: number, scope?: InstallationTokenScope): Promise<GitCloneCredential>;
  /** Drops the cached tokens of an installation (a 401 on it, an installation removed). */
  forgetInstallation(installationId: number): void;
}

/** HTTP status of a failed GitHub call, when the error came from an answer. */
export function githubErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof AcornError)) return undefined;
  const status = error.details?.status;
  return typeof status === "number" ? status : undefined;
}

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** Milliseconds of a Retry-After header (seconds or an HTTP date). */
function retryAfterMs(value: string | null, now: Date): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime());
}

/**
 * Wait before retrying an answer, or null when it is not retried: 429 and 5xx always, a 403 only
 * when it is a rate limit (Retry-After, or no request left). Retry-After wins, then the rate limit
 * reset, then an exponential backoff.
 */
export function retryDelay(response: { status: number; headers: Headers }, attempt: number, now: Date): number | null {
  const { status, headers } = response;
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = retryAfterMs(headers.get("retry-after"), now);
  const rateLimited = status === 429 || (status === 403 && (exhausted || retryAfter !== undefined));
  if (!rateLimited && status < 500) return null;
  if (retryAfter !== undefined) return retryAfter;
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (exhausted && Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now.getTime());
  return BACKOFF_MS * 2 ** attempt;
}

function codeFor(status: number, auth: GitHubAuth["kind"]): ErrorCode {
  if (status === 401)
    return auth === "app" ? "GIT_APP_NOT_CONFIGURED" : auth === "none" ? "UNAUTHORIZED" : "REPOSITORY_NOT_ACCESSIBLE";
  if (status === 403 || status === 404)
    return auth === "installation" ? "REPOSITORY_NOT_ACCESSIBLE" : status === 403 ? "FORBIDDEN" : "NOT_FOUND";
  if (status === 422) return "VALIDATION_ERROR";
  return "INTERNAL_ERROR";
}

/** Cache key of a token: the installation and its scope, order-free. */
function scopeKey(installationId: number, scope?: InstallationTokenScope): string {
  const repositories = (scope?.repositoryIds ?? []).toSorted((left, right) => left - right).join(",");
  const permissions = Object.entries(scope?.permissions ?? {})
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, level]) => `${name}:${level}`)
    .join(",");
  return `${installationId}|${repositories}|${permissions}`;
}

interface CachedToken {
  credential: GitCloneCredential;
  installationId: number;
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const apiUrl = trimSlash(options.apiUrl ?? GITHUB_API_URL);
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? sleepFor;
  const now = options.now ?? (() => new Date());
  const retries = Math.max(0, options.retries ?? DEFAULT_RETRIES);
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;

  let appKey: { appId: number; pem: string; key: CryptoKey } | undefined;
  let appJwt: { appId: number; pem: string; token: string; expiresAt: Date } | undefined;
  const tokens = new Map<string, CachedToken>();
  const minting = new Map<string, Promise<GitCloneCredential>>();

  async function appAuthorization(): Promise<string> {
    const credentials = await options.credentials();
    if (!credentials) throw new AcornError("GIT_APP_NOT_CONFIGURED", "No GitHub App is configured");
    const { appId, privateKeyPem: pem } = credentials;
    if (
      appJwt &&
      appJwt.appId === appId &&
      appJwt.pem === pem &&
      appJwt.expiresAt.getTime() - APP_JWT_REFRESH_MS > now().getTime()
    )
      return `Bearer ${appJwt.token}`;
    if (!appKey || appKey.appId !== appId || appKey.pem !== pem)
      appKey = { appId, pem, key: await importAppPrivateKey(pem) };
    const signed = await signAppJwt(appKey.key, appId, now());
    appJwt = { appId, pem, ...signed };
    return `Bearer ${signed.token}`;
  }

  async function authorization(auth: GitHubAuth): Promise<string | undefined> {
    if (auth.kind === "none") return undefined;
    if (auth.kind === "app") return appAuthorization();
    return `token ${(await installationToken(auth.installationId)).token}`;
  }

  async function request<T>(input: GitHubRequest): Promise<GitHubResponse<T>> {
    const url = new URL(`${apiUrl}${input.path.startsWith("/") ? "" : "/"}${input.path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) url.searchParams.set(key, value);
    const label = `${input.method} ${url.pathname}`;
    let refreshedToken = false;
    for (let attempt = 0; ; attempt += 1) {
      const headers = new Headers({
        accept: GITHUB_MEDIA_TYPE,
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": USER_AGENT,
      });
      const auth = await authorization(input.auth);
      if (auth) headers.set("authorization", auth);
      if (input.body !== undefined) headers.set("content-type", "application/json");
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: input.method,
          headers,
          ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
          redirect: "follow",
        });
      } catch {
        // The fetch error may quote the URL or the headers: only the request line is reported.
        if (attempt < retries) {
          await sleep(Math.min(BACKOFF_MS * 2 ** attempt, maxRetryDelayMs));
          continue;
        }
        throw new AcornError("INTERNAL_ERROR", `GitHub could not be reached for ${label}`, { retryable: true });
      }
      if (response.ok) {
        const text = await response.text();
        let data: unknown;
        try {
          data = text.length > 0 ? JSON.parse(text) : undefined;
        } catch {
          throw new AcornError("INTERNAL_ERROR", `GitHub answered ${label} with a body that is not JSON`, {
            status: response.status,
          });
        }
        return { status: response.status, data: data as T, headers: response.headers };
      }
      // The body may echo the request: dropped unread.
      await response.body?.cancel();
      const wait = retryDelay(response, attempt, now());
      if (wait !== null && attempt < retries && wait <= maxRetryDelayMs) {
        await sleep(wait);
        continue;
      }
      // A revoked or expired installation token: one more try with a fresh one.
      if (response.status === 401 && input.auth.kind === "installation" && !refreshedToken) {
        refreshedToken = true;
        forgetInstallation(input.auth.installationId);
        continue;
      }
      if (response.status === 401 && input.auth.kind === "app") appJwt = undefined;
      const details: Record<string, string | number | boolean> = { status: response.status };
      const requestId = response.headers.get("x-github-request-id");
      if (requestId) details.githubRequestId = requestId;
      if (wait !== null) {
        details.retryable = true;
        if (wait > maxRetryDelayMs) details.retryAfterMs = wait;
      }
      throw new AcornError(
        codeFor(response.status, input.auth.kind),
        `GitHub answered ${response.status} to ${label}`,
        details
      );
    }
  }

  async function mint(installationId: number, scope?: InstallationTokenScope): Promise<GitCloneCredential> {
    const body =
      scope?.repositoryIds || scope?.permissions
        ? {
            ...(scope.repositoryIds ? { repository_ids: scope.repositoryIds } : {}),
            ...(scope.permissions ? { permissions: scope.permissions } : {}),
          }
        : undefined;
    let answer: GitHubResponse<{ token?: unknown; expires_at?: unknown }>;
    try {
      answer = await request({
        method: "POST",
        path: `/app/installations/${installationId}/access_tokens`,
        auth: { kind: "app" },
        body,
      });
    } catch (error) {
      const status = githubErrorStatus(error);
      // 404: the installation is gone; 403: suspended; 422: the scope's repositories are not covered.
      if (status === 403 || status === 404 || status === 422)
        throw new AcornError(
          "REPOSITORY_NOT_ACCESSIBLE",
          `The GitHub App installation ${installationId} is missing, suspended or does not cover the repository`,
          { status, installationId }
        );
      throw error;
    }
    const { token, expires_at: expiresAt } = answer.data ?? {};
    const expires = typeof expiresAt === "string" ? new Date(expiresAt) : new Date(Number.NaN);
    if (typeof token !== "string" || token.length === 0 || Number.isNaN(expires.getTime()))
      throw new AcornError("INTERNAL_ERROR", "GitHub answered an installation token without token or expiry");
    return { username: "x-access-token", token, expiresAt: expires };
  }

  async function installationToken(
    installationId: number,
    scope?: InstallationTokenScope
  ): Promise<GitCloneCredential> {
    const key = scopeKey(installationId, scope);
    const cached = tokens.get(key);
    if (cached && cached.credential.expiresAt.getTime() - INSTALLATION_TOKEN_REFRESH_MS > now().getTime())
      return { ...cached.credential };
    const pending = minting.get(key);
    if (pending) return { ...(await pending) };
    const promise = mint(installationId, scope);
    minting.set(key, promise);
    try {
      const credential = await promise;
      tokens.set(key, { credential, installationId });
      return { ...credential };
    } finally {
      minting.delete(key);
    }
  }

  function forgetInstallation(installationId: number): void {
    for (const [key, cached] of tokens) if (cached.installationId === installationId) tokens.delete(key);
  }

  return { request, installationToken, forgetInstallation };
}
