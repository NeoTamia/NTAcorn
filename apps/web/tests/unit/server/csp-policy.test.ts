import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, githubOrigin } from "../../../server/csp-policy";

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

  it("posts the GitHub App manifest to github.com by default", () => {
    const policy = contentSecurityPolicy("n0nce", "https://api.acorn.example.com");
    expect(directive(policy, "form-action")).toEqual(["'self'", "https://github.com"]);
    expect(directive(contentSecurityPolicy("n0nce", "https://api.acorn.example.com", ""), "form-action")).toEqual([
      "'self'",
      "https://github.com",
    ]);
  });

  it("allows the configured GitHub Enterprise Server origin instead (NTA-98)", () => {
    const policy = contentSecurityPolicy("n0nce", "https://api.acorn.example.com", "https://ghe.example.com/");
    expect(directive(policy, "form-action")).toEqual(["'self'", "https://ghe.example.com"]);
    // Only the origin: a path prefix or a port of the configured URL stays out of the source list.
    expect(githubOrigin("http://127.0.0.1:18602/github")).toBe("http://127.0.0.1:18602");
  });

  it("falls back to github.com for a value that is not an http(s) URL", () => {
    expect(githubOrigin("not a url")).toBe("https://github.com");
    expect(githubOrigin("javascript:alert(1)")).toBe("https://github.com");
  });
});
