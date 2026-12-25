import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { AcornError, type GitAppCredentials } from "@neotamia/ntacorn-contracts";
import { GITHUB_API_VERSION, createGitHubClient, retryDelay, type GitHubClientOptions } from "@/index";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials: GitAppCredentials = {
  appId: 77,
  clientId: "Iv1.client",
  privateKeyPem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  webhookSecret: "webhook-secret-value",
  clientSecret: "client-secret-value",
};

interface Call {
  method: string;
  path: string;
  search: string;
  headers: Headers;
  body: unknown;
}

/** A fake fetch answering from a queue of responses (the last one repeats) or a handler. */
function harness(
  respond: (call: Call, index: number) => Response | Promise<Response>,
  options: Partial<GitHubClientOptions> = {}
) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let clock = new Date("2026-12-26T10:00:00.000Z");
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.search,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  }) as typeof fetch;
  const client = createGitHubClient({
    apiUrl: "http://github.test",
    credentials: async () => credentials,
    fetch: fetchImpl,
    sleep: async ms => {
      sleeps.push(ms);
    },
    now: () => clock,
    ...options,
  });
  return {
    client,
    calls,
    sleeps,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    get now() {
      return clock;
    },
  };
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers });
const tokenAnswer = (token: string, expiresAt: Date) =>
  json({ token, expires_at: expiresAt.toISOString(), permissions: {} }, 201);
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as AcornError
  );

describe("requests", () => {
  test("send the media type, the API version and the App JWT", async () => {
    const { client, calls } = harness(() => json({ id: 77 }));
    const answer = await client.request<{ id: number }>({ method: "GET", path: "/app", auth: { kind: "app" } });
    expect(answer).toMatchObject({ status: 200, data: { id: 77 } });
    const headers = calls[0]?.headers as Headers;
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.get("x-github-api-version")).toBe(GITHUB_API_VERSION);
    expect(headers.get("user-agent")).toBe("NTAcorn");
    const jwt = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const [header = "", claims = "", signature = ""] = jwt.split(".");
    expect(
      verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"))
    ).toBe(true);
  });

  test("send a JSON body and the query", async () => {
    const { client, calls } = harness(() => json([], 201));
    await client.request({
      method: "POST",
      path: "/repos/acme/api/deployments",
      auth: { kind: "none" },
      query: { per_page: "100" },
      body: { ref: "main" },
    });
    expect(calls[0]).toMatchObject({ method: "POST", search: "?per_page=100", body: { ref: "main" } });
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(calls[0]?.headers.get("authorization")).toBeNull();
  });

  test("reuse the App JWT until a minute before it expires", async () => {
    const { client, calls, advance } = harness(() => json({}));
    const app = { method: "GET", path: "/app", auth: { kind: "app" } } as const;
    await client.request(app);
    advance(7 * 60_000);
    await client.request(app);
    advance(60_000);
    await client.request(app);
    const [first, second, third] = calls.map(call => call.headers.get("authorization"));
    expect(second).toBe(first as string);
    expect(third).not.toBe(first as string);
  });

  test("without App credentials: GIT_APP_NOT_CONFIGURED, nothing sent", async () => {
    const { client, calls } = harness(() => json({}), { credentials: async () => null });
    const error = await failure(client.request({ method: "GET", path: "/app", auth: { kind: "app" } }));
    expect(error.code).toBe("GIT_APP_NOT_CONFIGURED");
    expect(calls).toHaveLength(0);
  });
});

describe("retries", () => {
  test("a 5xx is retried with an exponential backoff", async () => {
    const { client, calls, sleeps } = harness((_call, index) => (index < 2 ? json({}, 503) : json({ ok: 1 })));
    const answer = await client.request({ method: "GET", path: "/x", auth: { kind: "none" } });
    expect(answer.data).toEqual({ ok: 1 });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("a 429 waits for Retry-After in seconds", async () => {
    const { client, sleeps } = harness((_call, index) =>
      index === 0 ? json({ message: "API rate limit exceeded" }, 429, { "retry-after": "7" }) : json({})
    );
    await client.request({ method: "GET", path: "/x", auth: { kind: "none" } });
    expect(sleeps).toEqual([7000]);
  });

  test("Retry-After as an HTTP date", () => {
    const now = new Date("2026-12-26T10:00:00.000Z");
    const headers = new Headers({ "retry-after": new Date(now.getTime() + 5000).toUTCString() });
    expect(retryDelay({ status: 503, headers }, 0, now)).toBe(5000);
  });

  test("a primary rate limit (403, no request left) waits for the reset", async () => {
    const h = harness((_call, index) =>
      index === 0
        ? json({ message: "API rate limit exceeded" }, 403, {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(h.now.getTime() / 1000) + 30),
          })
        : json({})
    );
    await h.client.request({ method: "GET", path: "/x", auth: { kind: "none" } });
    expect(h.sleeps).toEqual([30_000]);
  });

  test("a secondary rate limit (403 with Retry-After) is retried", async () => {
    const { client, sleeps } = harness((_call, index) =>
      index === 0 ? json({}, 403, { "retry-after": "2" }) : json({})
    );
    await client.request({ method: "GET", path: "/x", auth: { kind: "none" } });
    expect(sleeps).toEqual([2000]);
  });

  test.each([400, 401, 403, 404, 409, 422])("a plain %i is not retried", async status => {
    const { client, calls, sleeps } = harness(() => json({ message: "no" }, status));
    await failure(client.request({ method: "GET", path: "/x", auth: { kind: "none" } }));
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("a Retry-After over the ceiling fails at once", async () => {
    const { client, calls, sleeps } = harness(() => json({}, 429, { "retry-after": "3600" }));
    const error = await failure(client.request({ method: "GET", path: "/x", auth: { kind: "none" } }));
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(error.details).toMatchObject({ status: 429, retryable: true, retryAfterMs: 3_600_000 });
  });

  test("the backoff is capped by the ceiling too", async () => {
    const { client, sleeps } = harness(() => json({}, 500), { retries: 3, maxRetryDelayMs: 1500 });
    await failure(client.request({ method: "GET", path: "/x", auth: { kind: "none" } }));
    // 1000, then 2000 > 1500: the client gives up rather than waiting longer than allowed.
    expect(sleeps).toEqual([1000]);
  });

  test("gives up after the retries with INTERNAL_ERROR and the status", async () => {
    const { client, calls } = harness(() => json({ message: "Server Error" }, 502, { "x-github-request-id": "AB:12" }));
    const error = await failure(client.request({ method: "GET", path: "/repos/acme/api", auth: { kind: "none" } }));
    expect(calls).toHaveLength(4);
    expect(error).toBeInstanceOf(AcornError);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.message).toBe("GitHub answered 502 to GET /repos/acme/api");
    expect(error.details).toEqual({ status: 502, githubRequestId: "AB:12", retryable: true });
  });

  test("network errors are retried, and reported without the URL", async () => {
    const { client, calls } = harness(() => {
      throw new TypeError("fetch failed: http://github.test/x?token=leak");
    });
    const error = await failure(
      client.request({ method: "GET", path: "/x", auth: { kind: "none" }, query: { token: "leak" } })
    );
    expect(calls).toHaveLength(4);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.message).not.toContain("leak");
  });

  test("retries 0 sends once", async () => {
    const { client, calls } = harness(() => json({}, 503), { retries: 0 });
    await failure(client.request({ method: "GET", path: "/x", auth: { kind: "none" } }));
    expect(calls).toHaveLength(1);
  });
});

/** Mints `ghs_token<n>` for installation 5 and echoes the Authorization of other calls. */
const route = (h: { now: Date }, counter: { minted: number }) => (call: Call) => {
  if (call.path === "/app/installations/5/access_tokens") {
    counter.minted += 1;
    return tokenAnswer(`ghs_token${counter.minted}`, new Date(h.now.getTime() + 3_600_000));
  }
  return json({ authorization: call.headers.get("authorization") });
};
describe("installation tokens", () => {
  test("are minted with the App JWT and cached until 5 minutes before expiry", async () => {
    const counter = { minted: 0 };
    const h: ReturnType<typeof harness> = harness(call => route(h, counter)(call));
    const first = await h.client.installationToken(5);
    expect(first).toEqual({
      username: "x-access-token",
      token: "ghs_token1",
      expiresAt: new Date(h.now.getTime() + 3_600_000),
    });
    expect(h.calls[0]?.headers.get("authorization")).toStartWith("Bearer ");
    h.advance(54 * 60_000);
    expect((await h.client.installationToken(5)).token).toBe("ghs_token1");
    h.advance(60_001);
    expect((await h.client.installationToken(5)).token).toBe("ghs_token2");
    expect(counter.minted).toBe(2);
  });

  test("concurrent callers share one mint", async () => {
    const counter = { minted: 0 };
    const h: ReturnType<typeof harness> = harness(call => route(h, counter)(call));
    const tokens = await Promise.all([1, 2, 3].map(() => h.client.installationToken(5)));
    expect(new Set(tokens.map(token => token.token))).toEqual(new Set(["ghs_token1"]));
    expect(counter.minted).toBe(1);
  });

  test("a scope gives its own token, sent in the body", async () => {
    const counter = { minted: 0 };
    const h: ReturnType<typeof harness> = harness(call => route(h, counter)(call));
    await h.client.installationToken(5);
    const scoped = await h.client.installationToken(5, { repositoryIds: [9], permissions: { contents: "read" } });
    expect(scoped.token).toBe("ghs_token2");
    expect(h.calls[1]?.body).toEqual({ repository_ids: [9], permissions: { contents: "read" } });
    expect((await h.client.installationToken(5, { permissions: { contents: "read" }, repositoryIds: [9] })).token).toBe(
      "ghs_token2"
    );
  });

  test("installation requests carry the token; forgetInstallation drops it", async () => {
    const counter = { minted: 0 };
    const h: ReturnType<typeof harness> = harness(call => route(h, counter)(call));
    const repo = { method: "GET", path: "/repos/acme/api", auth: { kind: "installation", installationId: 5 } } as const;
    expect((await h.client.request<{ authorization: string }>(repo)).data.authorization).toBe("token ghs_token1");
    h.client.forgetInstallation(5);
    expect((await h.client.request<{ authorization: string }>(repo)).data.authorization).toBe("token ghs_token2");
  });

  test("a 401 on a cached token mints a fresh one and retries once", async () => {
    const counter = { minted: 0 };
    const h: ReturnType<typeof harness> = harness(call =>
      call.path === "/repos/acme/api" && call.headers.get("authorization") === "token ghs_token1"
        ? json({ message: "Bad credentials" }, 401)
        : route(h, counter)(call)
    );
    const answer = await h.client.request<{ authorization: string }>({
      method: "GET",
      path: "/repos/acme/api",
      auth: { kind: "installation", installationId: 5 },
    });
    expect(answer.data.authorization).toBe("token ghs_token2");
  });

  test.each([
    [404, "gone"],
    [403, "suspended"],
    [422, "not covering the repository"],
  ])("a %i on the mint (installation %s) is REPOSITORY_NOT_ACCESSIBLE", async status => {
    const { client } = harness(() => json({ message: "x" }, status));
    const error = await failure(client.installationToken(5, { repositoryIds: [9] }));
    expect(error.code).toBe("REPOSITORY_NOT_ACCESSIBLE");
    expect(error.details).toMatchObject({ status, installationId: 5 });
  });

  test("errors never carry the token, the key or the body", async () => {
    const counter = { minted: 0 };
    const h: ReturnType<typeof harness> = harness(call =>
      call.path === "/repos/acme/api"
        ? json({ message: "Not Found", echoed: "ghs_token1", key: credentials.privateKeyPem }, 404)
        : route(h, counter)(call)
    );
    const error = await failure(
      h.client.request({ method: "GET", path: "/repos/acme/api", auth: { kind: "installation", installationId: 5 } })
    );
    expect(error.code).toBe("REPOSITORY_NOT_ACCESSIBLE");
    const serialized = JSON.stringify({ message: error.message, details: error.details, stack: error.stack });
    expect(serialized).not.toContain("ghs_token1");
    expect(serialized).not.toContain("PRIVATE KEY");
    expect(serialized).not.toContain("Not Found");
  });

  test("a 401 on the App JWT is GIT_APP_NOT_CONFIGURED", async () => {
    const { client } = harness(() => json({ message: "A JSON web token could not be decoded" }, 401));
    const error = await failure(client.installationToken(5));
    expect(error.code).toBe("GIT_APP_NOT_CONFIGURED");
  });
});
