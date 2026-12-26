import type { AuthzTarget, Capability } from "@neotamia/ntacorn-contracts";
import type { ComputedRef, MaybeRefOrGetter } from "vue";

/**
 * Whether the signed-in principal may do `action` on `subject` (spec M4 2): pages hide or disable
 * an action when it is false. The API decides anyway and answers 403, so this is a convenience.
 *
 * Stub of the foundation S6: lot V implements it on GET /users/me and `defineAbilityFor` of
 * @neotamia/ntacorn-permissions. Until then it allows everything, so the pages of lots W and X keep
 * showing their actions.
 */
export function useCan(
  action: MaybeRefOrGetter<Capability>,
  subject: MaybeRefOrGetter<AuthzTarget>
): ComputedRef<boolean> {
  return computed(() => {
    // Read both so the stub keeps the reactivity of the real composable.
    toValue(action);
    toValue(subject);
    return true;
  });
}
