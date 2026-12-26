import { describe, expect, test } from "bun:test";
import { AcornError, type Authenticator, type Principal } from "@neotamia/ntacorn-contracts";
import { firstOf } from "@/auth/compose";
import { createStaticTokenAuthenticator } from "@/auth/static-token";

const USER: Principal = { subject: "u1", kind: "user", scopes: ["*"], userId: "01a2b215-0000-7000-8000-000000000001" };
const request = (authorization?: string) =>
  new Request("http://localhost/api/v1/projects", authorization ? { headers: { authorization } } : {});

/** Recognises one bearer value, and counts its calls. */
function fixed(value: string, principal: Principal) {
  const authenticator = {
    calls: 0,
    async authenticate(incoming: Request) {
      authenticator.calls += 1;
      return incoming.headers.get("authorization") === `Bearer ${value}` ? principal : null;
    },
  };
  return authenticator;
}

describe("firstOf", () => {
  const TOKEN = "t".repeat(40);

  test("the static token alone behaves as before", async () => {
    const authenticator = firstOf(createStaticTokenAuthenticator(TOKEN));
    expect(await authenticator.authenticate(request(`Bearer ${TOKEN}`))).toEqual({
      subject: "admin",
      kind: "admin",
      scopes: ["*"],
    });
    expect(await authenticator.authenticate(request("Bearer wrong"))).toBeNull();
    expect(await authenticator.authenticate(request())).toBeNull();
  });

  test("the first authenticator that recognises the request wins, the next ones are not asked", async () => {
    const session = fixed("session", USER);
    const apiToken = fixed("pat", { ...USER, tokenId: "01a2b215-0000-7000-8000-000000000002" });
    const authenticator = firstOf(session, apiToken, createStaticTokenAuthenticator(TOKEN));
    expect(await authenticator.authenticate(request("Bearer session"))).toBe(USER);
    expect(apiToken.calls).toBe(0);
    expect((await authenticator.authenticate(request("Bearer pat")))?.tokenId).toBeDefined();
    expect((await authenticator.authenticate(request(`Bearer ${TOKEN}`)))?.kind).toBe("admin");
    expect(await authenticator.authenticate(request("Bearer nobody"))).toBeNull();
  });

  test("an authenticator that throws stops the chain with its error", async () => {
    const expired: Authenticator = {
      async authenticate() {
        throw new AcornError("TOKEN_EXPIRED", "The API token expired");
      },
    };
    const fallback = fixed("pat", USER);
    const authenticator = firstOf(expired, fallback);
    await expect(authenticator.authenticate(request("Bearer pat"))).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    expect(fallback.calls).toBe(0);
  });

  test("no authenticator recognises nobody", async () => {
    expect(await firstOf().authenticate(request("Bearer x"))).toBeNull();
  });
});
