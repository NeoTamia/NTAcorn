import type { Authenticator } from "@neotamia/ntacorn-contracts";

/**
 * The first principal an authenticator finds, trying them in order (spec M4 3): in M4
 * `firstOf(sessionAuth, apiTokenAuth, staticTokenAuth)`. An authenticator returns null when the
 * request carries nothing it recognises; one that throws (TOKEN_EXPIRED, TWO_FACTOR_REQUIRED) stops
 * the chain with its problem, so an expired API token is never retried as another kind of token.
 */
export function firstOf(...authenticators: Authenticator[]): Authenticator {
  return {
    async authenticate(request) {
      for (const authenticator of authenticators) {
        // oxlint-disable-next-line no-await-in-loop -- in order: the first that recognises the request wins
        const principal = await authenticator.authenticate(request);
        if (principal) return principal;
      }
      return null;
    },
  };
}
