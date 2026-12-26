import { unwrap, type ApiClient } from "@neotamia/ntacorn-api-client";
import { toApiFailure, type ApiFailure } from "~/lib/api-error";

// Mutations of the operations pages (lot X): one call at a time per form or button, its failure
// kept for the form to show. A 401 drops the stored token like useApiData does.

type ApiResult<T> = Promise<{ data: T; error: null } | { data: null; error: unknown }>;

export interface Action {
  readonly pending: Readonly<Ref<boolean>>;
  readonly failure: Readonly<Ref<ApiFailure | undefined>>;
  /** The success body, or undefined when the call failed (see `failure`). */
  run<T>(request: (api: ApiClient) => ApiResult<T>): Promise<T | undefined>;
  reset(): void;
}

export interface ActionOptions {
  /**
   * A 401 that is not about the stored token (the single-use state of the GitHub callback) keeps
   * the visitor signed in.
   */
  keepTokenOn401?: boolean;
}

export function useAction(options: ActionOptions = {}): Action {
  const pending = ref(false);
  const failure = ref<ApiFailure>();
  const { clearToken } = useToken();
  const route = useRoute();

  async function run<T>(request: (api: ApiClient) => ApiResult<T>): Promise<T | undefined> {
    pending.value = true;
    failure.value = undefined;
    try {
      return await unwrap(request(useApi()));
    } catch (error) {
      const next = toApiFailure(error);
      failure.value = next;
      if (next.status === 401 && !options.keepTokenOn401) {
        clearToken();
        void navigateTo({ path: "/login", query: { reason: "rejected", next: route.fullPath } });
      }
      return undefined;
    } finally {
      pending.value = false;
    }
  }

  return {
    pending: readonly(pending),
    failure: readonly(failure),
    run,
    reset: () => (failure.value = undefined),
  };
}
