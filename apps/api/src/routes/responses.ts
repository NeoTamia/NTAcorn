import { ApiProblemSchema } from "@neotamia/ntacorn-contracts";

/** Success schema plus the problems every v1 route can answer. */
export const responses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...success,
  401: ApiProblemSchema,
  404: ApiProblemSchema,
  403: ApiProblemSchema,
  409: ApiProblemSchema,
  412: ApiProblemSchema,
  422: ApiProblemSchema,
  500: ApiProblemSchema,
  501: ApiProblemSchema,
  502: ApiProblemSchema,
  503: ApiProblemSchema,
});

/**
 * The same, plus 410 for the routes that answer INVITATION_INVALID. Kept apart so that every other
 * route's type stays as it was: each status repeated on every route weighs on the App declarations.
 */
export const invitationResponses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...responses(success),
  410: ApiProblemSchema,
});
