import { createApiClient, type ApiClient } from "@neotamia/ntacorn-api-client";

/** Typed API client, authenticated with the stored token unless another one is given. */
export function useApi(token?: string): ApiClient {
  const config = useRuntimeConfig();
  const stored = useToken().token.value;
  return createApiClient(import.meta.server ? config.apiBaseUrl : config.public.apiBaseUrl, {
    token: token ?? stored ?? undefined,
  });
}
