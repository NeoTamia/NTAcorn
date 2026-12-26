import { unwrap, type ApiClient } from "@neotamia/ntacorn-api-client";
import type { MaybeRefOrGetter } from "vue";
import { toApiFailure, type ApiFailure } from "~/lib/api-error";

type ApiResult<T> = Promise<{ data: T; error: null } | { data: null; error: unknown }>;
type Outcome<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

/**
 * Loads one API resource. Failures come back as an ApiFailure instead of a thrown error, so pages
 * render their own error state. A 401 sends the visitor to the sign-in page, or to the second factor
 * setup for TWO_FACTOR_REQUIRED (followUnauthenticated).
 */
export function useApiData<T>(key: MaybeRefOrGetter<string>, request: (api: ApiClient) => ApiResult<T>) {
  const route = useRoute();

  const result = useAsyncData<Outcome<T>>(
    key,
    async () => {
      try {
        return { ok: true, data: await unwrap(request(useApi())) };
      } catch (error) {
        return { ok: false, failure: toApiFailure(error) };
      }
    },
    {
      // Pages share keys (a resource is read by its page and by its deployments' page). Nuxt 4 purges
      // a key's data when the page that read it unmounts, after the next page took the same key,
      // which leaves the next page blank and its refresh inert. A custom getCachedData turns that
      // purge off; it caches nothing (client rendering only), so every page still fetches.
      getCachedData: () => undefined,
    }
  );

  watch(
    () => result.data.value,
    outcome => {
      if (outcome && !outcome.ok) void followUnauthenticated(outcome.failure, route.fullPath);
    },
    { immediate: true }
  );

  const data = computed(() => (result.data.value?.ok ? result.data.value.data : undefined));
  const failure = computed(() => (result.data.value && !result.data.value.ok ? result.data.value.failure : undefined));
  // First load only: a refresh keeps the previous content on screen.
  const loading = computed(() => result.status.value === "pending" && result.data.value === undefined);

  return {
    data,
    failure,
    loading,
    pending: computed(() => result.status.value === "pending"),
    refresh: result.refresh,
  };
}

/** Calls `refresh` every `interval` milliseconds while `active` holds and the tab is visible. */
export function usePolling(active: () => boolean, refresh: () => Promise<unknown>, interval = 3000): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  watch(
    active,
    on => {
      stop();
      if (on && import.meta.client) {
        timer = setInterval(() => {
          if (document.visibilityState === "visible") void refresh();
        }, interval);
      }
    },
    { immediate: true }
  );
  onScopeDispose(stop);
}
