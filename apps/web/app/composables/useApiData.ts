import { unwrap, type ApiClient } from "@neotamia/ntacorn-api-client";
import type { MaybeRefOrGetter } from "vue";
import { toApiFailure, type ApiFailure } from "~/lib/api-error";

type ApiResult<T> = Promise<{ data: T; error: null } | { data: null; error: unknown }>;
type Outcome<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

/**
 * Loads one API resource. Failures come back as an ApiFailure instead of a thrown error, so pages
 * render their own error state. A 401 means the stored token is wrong: it is dropped and the visitor
 * goes back to the token screen.
 */
export function useApiData<T>(key: MaybeRefOrGetter<string>, request: (api: ApiClient) => ApiResult<T>) {
  const { clearToken } = useToken();
  const route = useRoute();

  const result = useAsyncData<Outcome<T>>(key, async () => {
    try {
      return { ok: true, data: await unwrap(request(useApi())) };
    } catch (error) {
      return { ok: false, failure: toApiFailure(error) };
    }
  });

  watch(
    () => result.data.value,
    outcome => {
      if (outcome && !outcome.ok && outcome.failure.status === 401) {
        clearToken();
        void navigateTo({ path: "/login", query: { reason: "rejected", next: route.fullPath } });
      }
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
