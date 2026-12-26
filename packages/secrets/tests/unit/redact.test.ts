import { describe, expect, test } from "bun:test";
import { SECRET_REDACTION_MASK as MASK } from "@neotamia/ntacorn-contracts";
import { NO_REDACTION, createRedactor } from "@/redact";

describe("createRedactor (M5-D)", () => {
  const secret = "s3cr3t+value/with=signs";
  const redactor = createRedactor([secret, "short", "another-secret"]);

  test("masks each value and counts the ones it masks", () => {
    expect(redactor.size).toBe(2);
    expect(redactor.redact(`token=${secret} and another-secret twice another-secret`)).toBe(
      `token=${MASK} and ${MASK} twice ${MASK}`
    );
  });

  test("masks the base64 and URL-encoded forms", () => {
    const base64 = Buffer.from(secret).toString("base64");
    const urlSafe = base64.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
    expect(redactor.redact(`Authorization: Basic ${base64}`)).toBe(`Authorization: Basic ${MASK}`);
    expect(redactor.redact(`jwt ${urlSafe}.`)).toBe(`jwt ${MASK}.`);
    expect(redactor.redact(`GET /?p=${encodeURIComponent(secret)} 200`)).toBe(`GET /?p=${MASK} 200`);
  });

  test("masks the JSON-escaped form, lowercase percent-encoding and unaligned base64 (L7)", () => {
    const quoted = 'pa"ss\\word-with-quote';
    const quoting = createRedactor([quoted]);
    expect(quoting.redact(`{"password":${JSON.stringify(quoted)}}`)).toBe(`{"password":"${MASK}"}`);
    const lower = encodeURIComponent(secret).replaceAll(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());
    expect(redactor.redact(`GET /?p=${lower} 200`)).toBe(`GET /?p=${MASK} 200`);
    // A Basic header encodes `user:secret`: the secret starts 1 or 2 bytes into a base64 group.
    for (const user of ["u", "ab", "abc", "deploy"]) {
      const header = Buffer.from(`${user}:${secret}`).toString("base64");
      const masked = redactor.redact(`Authorization: Basic ${header}`);
      expect(masked).toContain(MASK);
      // What is left in clear is at most the user and two characters around the secret.
      expect(masked.replace("Authorization: Basic ", "").replace(MASK, "").length).toBeLessThanOrEqual(
        Math.ceil(((user.length + 1) * 4) / 3) + 4
      );
    }
  });

  test("ignores values shorter than the minimum length", () => {
    expect(redactor.redact("short and admin stay")).toBe("short and admin stay");
    expect(createRedactor(["12345"])).toBe(NO_REDACTION);
  });

  test("masks the longest value first and treats values as text, not patterns", () => {
    const overlapping = createRedactor(["abcdef", "abcdefghij", "a.b*c(d)"]);
    expect(overlapping.redact("abcdefghij abcdef a.b*c(d) aXbbc(d)")).toBe(`${MASK} ${MASK} ${MASK} aXbbc(d)`);
  });

  test("masks each line of a multi-line value", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
    const pemRedactor = createRedactor([pem]);
    expect(pemRedactor.redact("key line MIIEvQIBADANBgkqhkiG9w0BAQEFAASC")).toBe(`key line ${MASK}`);
  });
});
