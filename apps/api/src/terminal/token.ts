import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Session tokens of the terminal (M4-E): `<payload>.<signature>`, base64url, the signature an
// HMAC-SHA256 of the payload. The payload names the session and its expiry; the session itself
// stays in the memory of the API process that issued it, so the key can be per process too.

export interface TerminalTokenClaims {
  /** Session id. */
  sid: string;
  /** Expiry, epoch milliseconds. */
  exp: number;
}

export interface TerminalTokenSigner {
  sign(claims: TerminalTokenClaims): string;
  /** The claims of a token signed with this key and not expired, else null. */
  verify(token: string, now?: number): TerminalTokenClaims | null;
}

export function createTerminalTokenSigner(key: Uint8Array = randomBytes(32)): TerminalTokenSigner {
  const mac = (payload: string) => createHmac("sha256", key).update(payload).digest();

  return {
    sign(claims) {
      const payload = Buffer.from(JSON.stringify({ sid: claims.sid, exp: claims.exp })).toString("base64url");
      return `${payload}.${mac(payload).toString("base64url")}`;
    },
    verify(token, now = Date.now()) {
      const [payload, signature, extra] = token.split(".");
      if (!payload || !signature || extra !== undefined) return null;
      const expected = mac(payload);
      const given = Buffer.from(signature, "base64url");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      let claims: unknown;
      try {
        claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      } catch {
        return null;
      }
      const { sid, exp } = (claims ?? {}) as Partial<TerminalTokenClaims>;
      if (typeof sid !== "string" || typeof exp !== "number" || exp <= now) return null;
      return { sid, exp };
    },
  };
}
