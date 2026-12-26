import { describe, expect, test } from "bun:test";
import { createTerminalTokenSigner } from "@/terminal";

describe("terminal session tokens", () => {
  test("verify what was signed until it expires", () => {
    const signer = createTerminalTokenSigner();
    const token = signer.sign({ sid: "session", exp: 2000 });
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(signer.verify(token, 1000)).toEqual({ sid: "session", exp: 2000 });
    expect(signer.verify(token, 2000)).toBeNull();
  });

  test("refuse another key, a changed payload and malformed tokens", () => {
    const signer = createTerminalTokenSigner();
    const token = signer.sign({ sid: "session", exp: 2000 });
    expect(createTerminalTokenSigner().verify(token, 1000)).toBeNull();
    const [, signature] = token.split(".");
    const forged = `${Buffer.from(JSON.stringify({ sid: "other", exp: 2000 })).toString("base64url")}.${signature}`;
    expect(signer.verify(forged, 1000)).toBeNull();
    for (const bad of ["", "a", "a.b.c", `${token}x`]) expect(signer.verify(bad, 1000)).toBeNull();
  });
});
