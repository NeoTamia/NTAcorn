import { AcornError, type Issue, type Result, type SecretProviderKind } from "@neotamia/ntacorn-contracts";

// What the providers share: options, a JSON call on `fetch` with a timeout, and errors that never
// carry a value, a credential nor the provider's own answer (M5-C).

/** What every provider reads: the scope of the environment's binding, resolved by the API. */
export interface ProviderOptions<Settings, Scope> {
  settings: Settings;
  /** The binding of an environment (its own, else its project's); null when there is none. */
  scopeFor(environmentId: string): Promise<Scope | null>;
  /** Default the global fetch; the fakes of test-utils/services in tests. */
  fetch?: typeof fetch | undefined;
  /** Per request. Default 10 s. */
  timeoutMs?: number | undefined;
}

export const DEFAULT_TIMEOUT_MS = 10_000;

export const unavailable = (kind: SecretProviderKind, why: string, details?: Record<string, string>): AcornError =>
  new AcornError("SECRET_PROVIDER_UNAVAILABLE", `The ${kind} provider ${why}`, { provider: kind, ...details });

export const notFound = (kind: SecretProviderKind, key: string): AcornError =>
  new AcornError("SECRET_NOT_FOUND", `Secret ${key} not found in the ${kind} provider`, { provider: kind, key });

/**
 * A ref key stays below the path an owner bound (security review): a `.` or `..` segment, which
 * URLs and providers resolve, would reach the paths of other projects. A backslash counts as a
 * separator, as in WHATWG URLs.
 */
export const leavesScope = (path: string): boolean =>
  path.split(/[/\\]/).some(segment => segment === "." || segment === "..");

/** Base URL without trailing slash. */
export const baseUrl = (url: string): string => url.replace(/\/+$/, "");

export interface JsonCall {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal | undefined;
}

export interface JsonAnswer {
  status: number;
  /** Parsed JSON, undefined when the body is not JSON. */
  body: unknown;
}

/** A JSON request; a transport failure or a timeout becomes SECRET_PROVIDER_UNAVAILABLE. */
export function createJsonClient(
  kind: SecretProviderKind,
  options: { fetch?: typeof fetch | undefined; timeoutMs?: number | undefined }
): (url: string, call?: JsonCall) => Promise<JsonAnswer> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (url, call = {}) => {
    if (call.signal?.aborted) throw call.signal.reason;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: call.method ?? "GET",
        headers: {
          accept: "application/json",
          ...(call.body === undefined ? {} : { "content-type": "application/json" }),
          ...call.headers,
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        signal,
        redirect: "error",
      });
    } catch {
      if (call.signal?.aborted) throw call.signal.reason;
      // The cause (a DNS name, a TLS detail) stays out of the message, which is stored and shown.
      throw unavailable(kind, timeout.aborted ? "did not answer in time" : "is unreachable");
    }
    const text = await response.text().catch(() => "");
    let body: unknown;
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  };
}

/** The usual answer statuses: credentials refused, then any other failure. */
export function checkStatus(kind: SecretProviderKind, answer: JsonAnswer, what: string): void {
  if (answer.status === 401 || answer.status === 403) throw unavailable(kind, `refused the credentials (${what})`);
  if (answer.status === 429) throw unavailable(kind, `is rate limiting (${what})`);
  if (answer.status < 200 || answer.status >= 300)
    throw unavailable(kind, `answered ${answer.status} (${what})`, { status: String(answer.status) });
}

/** A record from an answer, or undefined. */
export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** `test()` of a provider: the AcornError of `check`, if any, as one issue. */
export async function tested(check: () => Promise<void>): Promise<Result<void, Issue[]>> {
  try {
    await check();
    return { ok: true, value: undefined };
  } catch (error) {
    const code = error instanceof AcornError ? error.code : "SECRET_PROVIDER_UNAVAILABLE";
    const message = error instanceof AcornError ? error.message : "The provider check failed";
    return { ok: false, error: [{ path: "", code, message }] };
  }
}

/** A token cached until shortly before it expires; concurrent callers share one login. */
export function createTokenCache(
  login: (signal: AbortSignal | undefined) => Promise<{ token: string; expiresInSeconds?: number | undefined }>,
  now: () => number = Date.now
): { get(signal?: AbortSignal): Promise<string>; clear(): void } {
  let cached: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  return {
    async get(signal) {
      if (cached && cached.expiresAt > now()) return cached.token;
      pending ??= login(signal)
        .then(({ token, expiresInSeconds }) => {
          // A minute of margin, at most half the lifetime: a token never expires during a call.
          const lifetime = (expiresInSeconds ?? 300) * 1000;
          cached = { token, expiresAt: now() + lifetime - Math.min(60_000, lifetime / 2) };
          return token;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    clear() {
      cached = undefined;
    },
  };
}

/** The scope of the environment, or SECRET_PROVIDER_UNAVAILABLE when the project is not bound. */
export async function requireScope<Scope>(
  kind: SecretProviderKind,
  scopeFor: (environmentId: string) => Promise<Scope | null>,
  environmentId: string
): Promise<Scope> {
  const scope = await scopeFor(environmentId);
  if (!scope) throw unavailable(kind, "is not bound to this project or environment", { environmentId });
  return scope;
}
