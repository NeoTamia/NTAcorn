import { AcornError, type Authenticator, type Principal } from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";

/**
 * Derives `principal` (null when nobody is recognised) for the routes registered after it. Every
 * module of routes uses it with the same authenticator: Elysia deduplicates the plugin by name, so
 * the request is authenticated once, and the module's handlers are typed with `principal`. The 401
 * guard stays in routes/v1.ts.
 */
export function principalPlugin(authenticator: Authenticator) {
  return new Elysia({ name: "acorn-principal" }).derive("plugin", async ({ request }) => ({
    principal: await authenticator.authenticate(request),
  }));
}

/** The guard of routes/v1.ts answers 401 before any guarded handler; this only narrows the type. */
export function requirePrincipal(principal: Principal | null): Principal {
  if (!principal) throw new AcornError("UNAUTHENTICATED", "Authentication required");
  return principal;
}
