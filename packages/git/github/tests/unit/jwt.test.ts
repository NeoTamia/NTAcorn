import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { APP_JWT_BACKDATE_SECONDS, APP_JWT_LIFETIME_SECONDS, createAppJwt } from "@/index";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;

describe("createAppJwt", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  const seconds = now.getTime() / 1000;

  test.each([
    ["PKCS#1", pkcs1],
    ["PKCS#8", pkcs8],
  ])("signs RS256 with a %s key, verified by the public key", async (_format, pem) => {
    const token = await createAppJwt({ appId: 123456, privateKeyPem: pem, now });
    const [header = "", claims = "", signature = ""] = token.split(".");
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(claims)).toEqual({
      iat: seconds - APP_JWT_BACKDATE_SECONDS,
      exp: seconds - APP_JWT_BACKDATE_SECONDS + APP_JWT_LIFETIME_SECONDS,
      iss: "123456",
    });
    expect(
      verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"))
    ).toBe(true);
  });

  test("iat is 60 s back and exp at most 10 minutes ahead", async () => {
    const claims = decode((await createAppJwt({ appId: 1, privateKeyPem: pkcs1, now })).split(".")[1] ?? "");
    expect(claims.iat).toBe(seconds - 60);
    expect(Number(claims.exp) - seconds).toBeLessThanOrEqual(600);
    expect(Number(claims.exp) - Number(claims.iat)).toBe(600);
  });

  test("another key does not verify it", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
    const [header = "", claims = "", signature = ""] = (await createAppJwt({ appId: 1, privateKeyPem: pkcs8 })).split(
      "."
    );
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), other, Buffer.from(signature, "base64url"))).toBe(
      false
    );
  });

  test.each([
    ["not a PEM", "not a key"],
    ["a public key", publicKey.export({ type: "spki", format: "pem" }).toString()],
    ["a corrupted key", pkcs1.replace(/[A-Za-z]{8}\n/, "AAAAAAAA\n")],
  ])("refuses %s with GIT_APP_NOT_CONFIGURED and no key material", async (_case, pem) => {
    const error = await createAppJwt({ appId: 1, privateKeyPem: pem }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcornError);
    expect((error as AcornError).code).toBe("GIT_APP_NOT_CONFIGURED");
    expect((error as AcornError).message).toBe("The GitHub App private key is not a readable RSA PEM key");
  });
});
