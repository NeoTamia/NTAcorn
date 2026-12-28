import type { CurrentPrincipal } from "@neotamia/ntacorn-contracts";
import { toApiFailure, type ApiFailure } from "~/lib/api-error";
import { signOut as signOutOfBetterAuth } from "~/lib/auth-client";

type SessionState =
  | { status: "unknown" }
  | { status: "signed-in"; current: CurrentPrincipal }
  | { status: "signed-out" }
  /** An owner or admin without a second factor while the instance requires one (M4-B). */
  | { status: "two-factor-required" }
  /** The API answered something else than 401 (unreachable, 501 before lot U): the pages show it. */
  | { status: "unavailable"; failure: ApiFailure };

/** Key of useAbility (lot V), reloaded with the session so that useCan follows a sign-in. */
const ABILITY_KEY = "acorn:current-principal";

/**
 * Who is signed in, from GET /users/me: a Better Auth session (cookie) or the administrator token
 * (sessionStorage), for the header and the sign-in flow. Loaded once per tab and shared; `refresh`
 * reloads it, and the ability behind useCan, after a sign-in.
 */
export function useSession() {
  const state = useState<SessionState>("session", () => ({ status: "unknown" }));
  const { token, clearToken } = useToken();

  async function refresh(): Promise<SessionState> {
    try {
      const { data, error } = await useApi().api.v1.users.me.get();
      if (error) {
        const failure = toApiFailure(error);
        state.value =
          failure.code === "TWO_FACTOR_REQUIRED"
            ? { status: "two-factor-required" }
            : failure.status === 401
              ? { status: "signed-out" }
              : { status: "unavailable", failure };
      } else if (data?.principal) {
        state.value = { status: "signed-in", current: data };
      } else {
        state.value = { status: "signed-out" };
      }
    } catch (error) {
      state.value = { status: "unavailable", failure: toApiFailure(error) };
    }
    // Not awaited: during the first navigation (route middleware) the refresh hook only settles once
    // the app is mounted.
    void refreshNuxtData(ABILITY_KEY);
    return state.value;
  }

  async function ensure(): Promise<SessionState> {
    return state.value.status === "unknown" ? refresh() : state.value;
  }

  /** Ends the Better Auth session (when there is one) and forgets the administrator token. */
  async function signOut(): Promise<void> {
    const usedToken = Boolean(token.value);
    clearToken();
    if (!usedToken) await signOutOfBetterAuth().catch(() => undefined);
    state.value = { status: "signed-out" };
    clearNuxtData();
    await navigateTo("/auth/login");
  }

  const current = computed(() => (state.value.status === "signed-in" ? state.value.current : undefined));

  /** How the header names the caller: the user's name, or what the token is. */
  const displayName = computed(() => {
    const value = current.value;
    if (!value) return undefined;
    if (value.user) return value.user.name || value.user.email;
    return value.principal.kind === "admin" ? "Administrator token" : value.principal.subject;
  });

  return { state: readonly(state), current, displayName, refresh, ensure, signOut };
}

/** Where a second factor is set up; the only page left to a principal that must enable one. */
export const SECOND_FACTOR_PATH = "/auth/account";

/**
 * Sends the visitor where a 401 leads (spec M4 3): TWO_FACTOR_REQUIRED to the second factor setup,
 * UNAUTHENTICATED (or UNAUTHORIZED, before M4) to the sign-in page, after dropping a stored token.
 * Returns whether it navigated.
 */
export async function followUnauthenticated(failure: ApiFailure | undefined, from: string): Promise<boolean> {
  if (failure?.status !== 401) return false;
  if (failure.code === "TWO_FACTOR_REQUIRED") {
    useState<SessionState>("session").value = { status: "two-factor-required" };
    await navigateTo({ path: SECOND_FACTOR_PATH, query: { required: "1" } });
    return true;
  }
  useToken().clearToken();
  useState<SessionState>("session").value = { status: "signed-out" };
  await navigateTo({ path: "/auth/login", query: { reason: "expired", next: from } });
  return true;
}
