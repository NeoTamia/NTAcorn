import { createAuthorizer, type AbilityContext } from "@neotamia/ntacorn-permissions";
import type { ControlPlaneDependencies } from "../control-plane/types";
import { createSubjectLoader } from "./subjects";

/**
 * The authorization behind the guard of routes/v1.ts (spec M4 4.3, lot V): the CASL Authorizer
 * of packages/permissions and the loader of the subjects its ABAC conditions read.
 */
export function createAuthzService(
  dependencies: Pick<ControlPlaneDependencies, "repositories" | "store">,
  context: AbilityContext = {}
) {
  return {
    authorizer: createAuthorizer(context),
    subjects: createSubjectLoader(dependencies),
  };
}

export type AuthzService = ReturnType<typeof createAuthzService>;
