import { AcornError } from "@neotamia/ntacorn-contracts";

// Fixed-window rate limit of the public routes NTAcorn serves itself (bootstrap, device flow).
// Better Auth limits its own routes (sign-in, sign-up, second factor). In memory: one API process
// serves an instance, and a restart only resets the windows.

export interface RateLimitRule {
  /** Window, in seconds. */
  window: number;
  max: number;
}

export interface RateLimiter {
  /** Counts one attempt for `key`; throws RATE_LIMITED past the rule's maximum in the window. */
  consume(key: string, rule: RateLimitRule): void;
}

export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { startedAt: number; count: number }>();
  return {
    consume(key, rule) {
      const at = now();
      const windowMs = rule.window * 1_000;
      // Drop the windows that ended, so keys of past clients do not accumulate.
      if (windows.size > 10_000)
        for (const [entry, state] of windows) if (at - state.startedAt >= windowMs) windows.delete(entry);
      const state = windows.get(key);
      if (!state || at - state.startedAt >= windowMs) {
        windows.set(key, { startedAt: at, count: 1 });
        return;
      }
      state.count += 1;
      if (state.count > rule.max) {
        const retryAfter = Math.ceil((state.startedAt + windowMs - at) / 1_000);
        throw new AcornError("RATE_LIMITED", "Too many attempts, try again later", { retryAfter });
      }
    },
  };
}

/**
 * The client address: the first X-Forwarded-For hop, which acorn-caddy sets (it replaces what the
 * client sent), else the socket address. Never logged.
 */
export function clientAddress(request: Request, socketAddress?: string | undefined): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || socketAddress || "unknown";
}
