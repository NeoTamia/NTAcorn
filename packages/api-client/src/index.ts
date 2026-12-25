import { treaty } from "@elysia/eden";
import type { App } from "@neotamia/ntacorn-api";
import { API_TIMESTAMP_KEYS } from "@neotamia/ntacorn-contracts";

export type { App };
export type ApiClient = ReturnType<typeof treaty<App>>;

export interface ApiClientOptions {
  /** Administrator token (M1), sent as `Authorization: Bearer`. */
  token?: string | undefined;
  /** Replaces the global fetch, for tests and the CLI. */
  fetcher?: typeof fetch | undefined;
}

const TIMESTAMP_KEYS = new Set<string>(API_TIMESTAMP_KEYS);
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses a JSON body, turning only the contracts' timestamp keys into Date objects. Eden's own
 * parseDate converts every string that looks like a date, so a variable value or a label such as
 * "2026-01-01" would reach the CLI and the web app as a Date (spec 4.6).
 */
export function parseApiJson(text: string): unknown {
  return JSON.parse(text, (key, value: unknown) =>
    typeof value === "string" && TIMESTAMP_KEYS.has(key) && ISO_DATE_TIME.test(value) ? new Date(value) : value
  );
}

// Typed Eden client. `App` comes from the declarations the API build writes (apps/api/dist/index.d.ts),
// so consumers need no path alias into the API sources. Eden lives here rather than in each app: an
// app that also declares the Vue compiler's TypeScript 6 would install a second Elysia whose types
// no longer match the API's.
export function createApiClient(baseURL: string, options: ApiClientOptions = {}): ApiClient {
  return treaty<App>(baseURL, {
    parseDate: false,
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    ...(options.token ? { headers: { authorization: `Bearer ${options.token}` } } : {}),
    // Successful JSON bodies only: returning null lets Eden handle errors and other content types.
    onResponse: async response => {
      const type = response.headers.get("content-type")?.split(";")[0];
      if (!response.ok || type !== "application/json") return null;
      const text = await response.text();
      return text ? parseApiJson(text) : null;
    },
  });
}

// Returns the success body, or throws the EdenFetchError that carries the status and problem document.
export async function unwrap<T>(request: Promise<{ data: T; error: null } | { data: null; error: unknown }>) {
  const { data, error } = await request;
  if (error) throw error;
  return data as T;
}
