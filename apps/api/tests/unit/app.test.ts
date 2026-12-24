import { describe, expect, test } from "bun:test";
import { createApp } from "@/app";

const app = (ready: boolean) => createApp({ corsOrigins: [], isDatabaseReady: async () => ready });

async function problemFor(request: Request, ready = true) {
  const response = await app(ready).handle(request);
  expect(response.headers.get("content-type")).toStartWith("application/problem+json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body.requestId).toBe(response.headers.get("x-request-id") ?? "missing");
  return { status: response.status, body };
}

describe("API", () => {
  test("reports liveness", async () => {
    const response = await app(true).handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  test("answers unknown routes and an unavailable database with problems", async () => {
    expect(await problemFor(new Request("http://localhost/nope"))).toMatchObject({
      status: 404,
      body: { code: "NOT_FOUND", type: "not-found" },
    });
    expect(await problemFor(new Request("http://localhost/ready"), false)).toMatchObject({
      status: 503,
      body: { code: "NOT_READY" },
    });
  });
});
