import { describe, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { run } from "@/cli";
import { configPath } from "@/config";
import { makeIo, withHome } from "./support/fake-api";

// `acorn login` through the device flow (M4-C): the CLI asks for a code, prints where to approve
// it, polls at the interval the API gives and saves the personal API token it receives.

const URL = "http://acorn.test";
const SECRET = `acorn_pat_${"a".repeat(43)}`;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" },
  });

/** The device routes of the API: `outcomes` answer the polls in order. */
function deviceApi(outcomes: (() => Response)[]) {
  const requests: { path: string; body: unknown }[] = [];
  let polls = 0;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new globalThis.URL(request.url).pathname;
    const body = request.method === "POST" ? await request.json() : undefined;
    requests.push({ path, body });
    if (path === "/api/v1/tokens/device")
      return json(201, {
        deviceCode: "d".repeat(43),
        userCode: "BCDF-GHJK",
        verificationUrl: "https://acorn.test/auth/device?code=BCDF-GHJK",
        // The fake clock of makeIo starts at 0.
        expiresAt: new Date(600_000).toISOString(),
        interval: 5,
      });
    if (path === "/api/v1/tokens/device/token") {
      const outcome = outcomes[polls] ?? outcomes.at(-1);
      polls += 1;
      return outcome ? outcome() : json(500, {});
    }
    return json(404, { code: "NOT_FOUND", title: "Not found", status: 404 });
  }) as typeof fetch;
  return { fetcher, requests, polls: () => polls };
}

const approved = () =>
  json(200, {
    status: "approved",
    secret: SECRET,
    token: {
      id: "0194f5a0-0000-7000-8000-000000000001",
      userId: "0194f5a0-0000-7000-8000-000000000002",
      name: "acorn on laptop",
      prefix: SECRET.slice(0, 18),
      scopes: ["*"],
      expiresAt: "2027-03-26T10:00:00.000Z",
      createdAt: "2026-12-26T10:00:00.000Z",
    },
  });
const pending = () => json(200, { status: "pending" });

describe("acorn login (device flow)", () => {
  test("an interactive terminal gets a code to approve, then the token is saved with mode 0600", () =>
    withHome(async home => {
      const api = deviceApi([pending, pending, approved]);
      const io = makeIo({ home, fetcher: api.fetcher });
      expect(await run(["login", "--url", URL, "--name", "acorn on laptop"], io)).toBe(0);
      expect(io.errors()).toContain("https://acorn.test/auth/device?code=BCDF-GHJK");
      expect(io.errors()).toContain("BCDF-GHJK");
      expect(io.output()).toContain("Logged in to http://acorn.test with the API token acorn_pat_aaaaaaaa...");
      expect(io.output()).not.toContain(SECRET);
      expect(api.requests[0]).toEqual({ path: "/api/v1/tokens/device", body: { clientName: "acorn on laptop" } });
      expect(api.polls()).toBe(3);
      expect((await stat(configPath(home))).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(configPath(home), "utf8"))).toEqual({ url: URL, token: SECRET });
    }));

  test("--device forces the flow when standard input is not a terminal", () =>
    withHome(async home => {
      const api = deviceApi([approved]);
      const io = makeIo({ home, fetcher: api.fetcher, stdinIsTty: false });
      expect(await run(["login", "--url", URL, "--device", "--json"], io)).toBe(0);
      expect(JSON.parse(io.output())).toMatchObject({ url: URL, token: { prefix: SECRET.slice(0, 18) } });
    }));

  test("a denied code writes nothing", () =>
    withHome(async home => {
      const api = deviceApi([pending, () => json(200, { status: "denied" })]);
      const io = makeIo({ home, fetcher: api.fetcher });
      expect(await run(["login", "--url", URL], io)).toBe(1);
      expect(io.errors()).toContain("denied");
      await expect(stat(configPath(home))).rejects.toThrow();
    }));

  test("an expired code asks to start again", () =>
    withHome(async home => {
      const api = deviceApi([pending, () => json(401, { code: "TOKEN_EXPIRED", title: "Token expired", status: 401 })]);
      const io = makeIo({ home, fetcher: api.fetcher });
      expect(await run(["login", "--url", URL], io)).toBe(1);
      expect(io.errors()).toContain("expired");
    }));

  test("stops polling once the code expired on the client clock", () =>
    withHome(async home => {
      const api = deviceApi([pending]);
      const io = makeIo({ home, fetcher: api.fetcher });
      expect(await run(["login", "--url", URL], io)).toBe(1);
      // 600 s at 5 s per poll, plus the last one.
      expect(api.polls()).toBe(121);
    }));
});
