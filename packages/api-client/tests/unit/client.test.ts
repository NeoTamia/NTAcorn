import { describe, expect, test } from "bun:test";
import { createApiClient, parseApiJson, unwrap } from "@/index";

const environmentId = "0194f5a0-0000-7000-8000-000000000002";

function clientAnswering(status: number, body: unknown, contentType = "application/json") {
  const calls: Request[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": contentType } });
  }) as typeof fetch;
  return { calls, client: createApiClient("http://api.test", { token: "secret-token", fetcher }) };
}

describe("API client", () => {
  test("keeps date-like free text as strings and decodes timestamps (spec 4.6)", async () => {
    const { client, calls } = clientAnswering(200, {
      items: [{ key: "RELEASE_DATE", value: "2026-01-01", isSecret: false, updatedAt: "2026-12-25T10:00:00.000Z" }],
    });
    const list = await unwrap(client.api.v1.environments({ environmentId }).variables.get());
    expect(list.items[0]?.value).toBe("2026-01-01");
    expect(list.items[0]?.updatedAt).toBeInstanceOf(Date);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer secret-token");
  });

  test("returns problem documents as errors", async () => {
    const { client } = clientAnswering(
      501,
      { type: "not-implemented", code: "NOT_IMPLEMENTED", title: "Not implemented yet", status: 501 },
      "application/problem+json"
    );
    const { data, error } = await client.api.v1.projects.get();
    expect(data).toBeNull();
    expect(error?.status).toBe(501);
    expect(error?.value).toMatchObject({ code: "NOT_IMPLEMENTED" });
  });

  test("only converts the known timestamp keys holding an ISO date-time", () => {
    expect(parseApiJson('{"createdAt":"2026-12-25T10:00:00Z","labels":{"createdAt":"soon"},"at":"x"}')).toEqual({
      createdAt: new Date("2026-12-25T10:00:00Z"),
      labels: { createdAt: "soon" },
      at: "x",
    });
  });
});
