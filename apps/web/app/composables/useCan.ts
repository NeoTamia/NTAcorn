import { unwrap } from "@neotamia/ntacorn-api-client";
import type { AuthzTarget, Capability, CurrentPrincipal } from "@neotamia/ntacorn-contracts";
import { defineAbilityFor, toAbilitySubject, type AppAbility } from "@neotamia/ntacorn-permissions";
import type { ComputedRef, MaybeRefOrGetter } from "vue";

// What the signed-in principal may do (spec M4 2, lot V), for pages that hide or disable the
// actions it may not take. GET /users/me gives the principal; the ability is built in the browser
// by the same defineAbilityFor as the API guard, so the UI and the API agree. The API decides
// anyway and answers 403: this is a convenience, never a protection.

type CurrentPrincipalBody = CurrentPrincipal["principal"];

const KEY = "acorn:current-principal";

/** The principal, or null when the API does not tell (signed out, unreachable). */
async function loadPrincipal(): Promise<CurrentPrincipalBody | null> {
  try {
    return (await unwrap(useApi().api.v1.users.me.get())).principal;
  } catch {
    return null;
  }
}

export interface Ability {
  /** The principal from GET /users/me; null when unknown (signed out, unreachable, loading). */
  principal: ComputedRef<CurrentPrincipalBody | null>;
  /** Its CASL ability; null while unknown. */
  ability: ComputedRef<AppAbility | null>;
  /** True once GET /users/me answered (or failed). */
  ready: ComputedRef<boolean>;
  /** Not reactive, for loops and handlers: false while the principal is unknown. */
  can(action: Capability, subject: AuthzTarget): boolean;
  /** Loads the principal again, after a sign-in or a role change. */
  refresh(): Promise<void>;
}

/**
 * The signed-in principal and its ability, loaded once per page and shared by every caller. It is
 * loaded again when the stored token changes.
 */
export function useAbility(): Ability {
  const { token } = useToken();
  const { data, status, refresh } = useAsyncData(KEY, loadPrincipal, { watch: [token] });
  const principal = computed(() => data.value ?? null);
  const ability = computed(() => (principal.value ? defineAbilityFor(principal.value) : null));
  return {
    principal,
    ability,
    ready: computed(() => status.value === "success" || status.value === "error"),
    can: (action, subject) => ability.value?.can(action, toAbilitySubject(subject)) ?? false,
    refresh: () => refresh(),
  };
}

/**
 * Whether the signed-in principal may do `action` on `subject` (spec M4 2): pages hide or disable
 * an action when it is false. False while the principal loads, so a forbidden button never flashes.
 *
 * - `useCan("manageServers", "Server")`: a type alone asks whether the principal may act on some
 *   subject of that type (a "New server" button);
 * - `useCan("deploy", () => ({ type: "Resource", id, project: { id: projectId }, environment: { kind, serverId } }))`:
 *   a subject is decided on its attributes, as the API does (ABAC: a deployer limited to previews
 *   gets false on production).
 */
export function useCan(
  action: MaybeRefOrGetter<Capability>,
  subject: MaybeRefOrGetter<AuthzTarget>
): ComputedRef<boolean> {
  const { ability } = useAbility();
  return computed(() => ability.value?.can(toValue(action), toAbilitySubject(toValue(subject))) ?? false);
}
