import { describe, expect, it } from "vitest";
import { contentSecurityPolicy } from "../../../server/csp-policy";

const directive = (policy: string, name: string) =>
  policy
    .split("; ")
    .find(entry => entry.startsWith(`${name} `))
    ?.split(" ")
    .slice(1);

describe("contentSecurityPolicy", () => {
  it("lets the page reach the API over HTTPS and the terminal's WebSocket", () => {
    const policy = contentSecurityPolicy("n0nce", "https://api.acorn.example.com");
    expect(directive(policy, "connect-src")).toEqual([
      "'self'",
      "https://api.acorn.example.com",
      "wss://api.acorn.example.com",
    ]);
    expect(directive(policy, "script-src")).toEqual(["'self'", "'nonce-n0nce'"]);
  });

  it("keeps the port and uses ws for a plain HTTP API", () => {
    const policy = contentSecurityPolicy("n0nce", "http://127.0.0.1:18650/");
    expect(directive(policy, "connect-src")).toEqual(["'self'", "http://127.0.0.1:18650", "ws://127.0.0.1:18650"]);
  });
});
