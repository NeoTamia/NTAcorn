import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createFakeDoppler, type FakeDoppler } from "@neotamia/ntacorn-test-utils/services";
import { createDopplerProvider } from "@/doppler";
import { rejection } from "./support";

let fake: FakeDoppler;
beforeAll(() => {
  fake = createFakeDoppler({ port: Number(process.env.TEST_DOPPLER_PORT ?? 0) });
  fake.set("API_KEY", "doppler-key-1");
  fake.set("OTHER", "doppler-other");
});
afterAll(() => fake.stop());

const provider = (token = "dp.st.fake") =>
  createDopplerProvider({
    settings: { kind: "doppler", apiUrl: fake.url, token },
    scopeFor: async () => ({ kind: "doppler", project: "acorn", config: "prd" }),
  });

describe("createDopplerProvider", () => {
  test("reads every secret of a resolve in one call, without version", async () => {
    const before = fake.requests.length;
    const resolved = await provider().resolve(
      [
        { provider: "p", key: "API_KEY" },
        { provider: "p", key: "OTHER" },
      ],
      { environmentId: "env-1" }
    );
    expect(resolved.map(secret => [secret.value, secret.version])).toEqual([
      ["doppler-key-1", undefined],
      ["doppler-other", undefined],
    ]);
    expect(fake.requests.slice(before)).toHaveLength(1);
    expect(fake.requests.at(-1)?.query).toEqual({ project: "acorn", config: "prd" });
  });

  test("refuses a missing secret, a pinned version and a refused token", async () => {
    expect((await rejection(provider().resolve([{ provider: "p", key: "NOPE" }], { environmentId: "e" }))).code).toBe(
      "SECRET_NOT_FOUND"
    );
    expect(
      (await rejection(provider().resolve([{ provider: "p", key: "API_KEY", version: "3" }], { environmentId: "e" })))
        .code
    ).toBe("SECRET_NOT_FOUND");
    const refused = await rejection(
      provider("dp.st.wrong").resolve([{ provider: "p", key: "API_KEY" }], { environmentId: "e" })
    );
    expect(refused.code).toBe("SECRET_PROVIDER_UNAVAILABLE");
    expect(refused.message).not.toContain("dp.st.wrong");
  });

  test("test() lists names only", async () => {
    expect((await provider().test()).ok).toBe(true);
    expect(fake.requests.at(-1)?.path).toBe("/v3/configs/config/secrets/names");
    expect((await provider("dp.st.wrong").test()).ok).toBe(false);
  });
});
