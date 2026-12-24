import { treaty } from "@elysia/eden";
import type { App } from "@neotamia/monorepo-template-api";

export type { App };
export type ApiClient = ReturnType<typeof treaty<App>>;

// Typed Eden client. `App` comes from the declarations the API build writes (apps/api/dist/index.d.ts),
// so consumers need no path alias into the API sources. Eden lives here rather than in each app: an
// app that also declares the Vue compiler's TypeScript 6 would install a second Elysia whose types
// no longer match the API's.
export function createApiClient(baseURL: string): ApiClient {
  // Eden turns ISO 8601 strings back into Date objects, as the contracts' DateTimeSchema declares them.
  return treaty<App>(baseURL);
}

// Returns the success body, or throws the EdenFetchError that carries the status and problem document.
export async function unwrap<T>(request: Promise<{ data: T; error: null } | { data: null; error: unknown }>) {
  const { data, error } = await request;
  if (error) throw error;
  return data as T;
}
