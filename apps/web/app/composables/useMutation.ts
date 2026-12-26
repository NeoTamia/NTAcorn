import type { ApiClient } from "@neotamia/ntacorn-api-client";
import { toApiFailure, type ApiFailure } from "~/lib/api-error";

type ApiResult<T> = Promise<{ data: T; error: null } | { data: null; error: unknown }>;

/**
 * One write to the API (create, save, deploy...). `run` resolves with the body, or undefined after
 * a failure, which stays in `failure` (a problem document) for the form or dialog to show. A 401
 * sends the visitor back to the sign-in page, like useApiData.
 */
export function useMutation<Args extends unknown[], T>(request: (api: ApiClient, ...args: Args) => ApiResult<T>) {
  const pending = ref(false);
  const failure = ref<ApiFailure>();
  const route = useRoute();

  async function run(...args: Args): Promise<T | undefined> {
    pending.value = true;
    failure.value = undefined;
    try {
      const { data, error } = await request(useApi(), ...args);
      if (!error) return data as T;
      failure.value = toApiFailure(error);
    } catch (error) {
      failure.value = toApiFailure(error);
    } finally {
      pending.value = false;
    }
    if (failure.value?.status === 401) {
      useToken().clearToken();
      useState("session").value = { status: "signed-out" };
      await navigateTo({ path: "/auth/login", query: { reason: "expired", next: route.fullPath } });
    }
    return undefined;
  }

  function reset(): void {
    failure.value = undefined;
  }

  return { pending: readonly(pending), failure: readonly(failure), run, reset };
}
