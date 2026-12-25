import { timingSafeEqual } from "node:crypto";
import type { Authenticator, Principal } from "@neotamia/ntacorn-contracts";

const ADMIN: Principal = { subject: "admin", kind: "admin", scopes: ["*"] };

/**
 * Single administrator token of M1, read from ACORN_ADMIN_TOKEN_FILE by the startup code. Compared
 * in constant time. Without a token every request is refused (fail closed).
 */
export function createStaticTokenAuthenticator(token: string | undefined): Authenticator {
  const expected = token ? Buffer.from(token) : undefined;
  return {
    async authenticate(request) {
      if (!expected) return null;
      const header = request.headers.get("authorization") ?? "";
      const match = /^Bearer (.+)$/.exec(header);
      if (!match?.[1]) return null;
      const presented = Buffer.from(match[1]);
      return presented.length === expected.length && timingSafeEqual(presented, expected) ? ADMIN : null;
    },
  };
}
