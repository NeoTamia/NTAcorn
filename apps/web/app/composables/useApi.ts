import { createApiClient, type ApiClient } from "@neotamia/ntacorn-api-client";

/**
 * Sends the Better Auth session cookie (M4) with every call. The web and the API are different
 * origins of one site, so the cookie only travels with `credentials: "include"`; the API's CORS
 * allows credentials for the web origin. The global fetch is read at call time so tests can stub it.
 */
// Cast: the fetcher option is typed `typeof fetch`, whose Bun flavour adds a `preconnect` Eden never calls.
const withSession = ((input: RequestInfo | URL, init?: RequestInit) =>
  globalThis.fetch(input, { ...init, credentials: "include" })) as typeof fetch;

/** Typed API client, authenticated by the session cookie, or by the stored or given administrator token. */
export function useApi(token?: string): ApiClient {
  const config = useRuntimeConfig();
  const stored = useToken().token.value;
  return createApiClient(import.meta.server ? config.apiBaseUrl : config.public.apiBaseUrl, {
    token: token ?? stored ?? undefined,
    fetcher: withSession,
  });
}
