import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { coversHost, tarArchive, validateManualCertificate } from "@/certificates";
import { createTestPki, opensslAvailable, type TestPki } from "../pki";

// Validation of manual certificates (M5-L) on a test CA made with openssl for the run.

const DAY_MS = 86_400_000;
let pki: TestPki;
let shop: { certificatePem: string; keyPem: string };
let wildcard: { certificatePem: string; keyPem: string };
let chained: { certificatePem: string; keyPem: string };
let intermediatePem = "";

beforeAll(async () => {
  if (!opensslAvailable) return;
  pki = await createTestPki("Manual Test CA");
  shop = await pki.leaf("shop.acme.test", ["shop.acme.test", "www.acme.test"], { days: 30 });
  wildcard = await pki.leaf("*.apps.acme.test", ["*.apps.acme.test"], { days: 30 });
  chained = await pki.leaf("chained.acme.test", ["chained.acme.test"], { days: 30, intermediate: true });
  intermediatePem = await pki.intermediatePem();
});

afterAll(async () => {
  await pki?.dispose();
});

const reason = (result: ReturnType<typeof validateManualCertificate>): string => (result.ok ? "valid" : result.error);

describe("coversHost (one label per wildcard)", () => {
  test("exact names and single-label wildcards", () => {
    expect(coversHost(["shop.acme.test"], "SHOP.acme.test")).toBe(true);
    expect(coversHost(["*.acme.test"], "shop.acme.test")).toBe(true);
    expect(coversHost(["*.acme.test"], "a.shop.acme.test")).toBe(false);
    expect(coversHost(["*.acme.test"], "acme.test")).toBe(false);
    expect(coversHost(["*.acme.test"], "shopacme.test")).toBe(false);
  });
});

describe.skipIf(!opensslAvailable)("validateManualCertificate", () => {
  test("a matching pair covering the host gives its metadata, the key in PKCS#8", () => {
    const result = validateManualCertificate(shop, { host: "www.acme.test" });
    if (!result.ok) throw new Error(result.error);
    const leaf = new X509Certificate(shop.certificatePem);
    expect(result.value).toMatchObject({
      hosts: ["shop.acme.test", "www.acme.test"],
      subject: "CN=shop.acme.test",
      issuer: "CN=Manual Test CA, O=NTAcorn tests",
      notAfter: new Date(leaf.validTo),
      fingerprint: leaf.fingerprint256.replaceAll(":", "").toLowerCase(),
    });
    expect(result.value.keyPem).toStartWith("-----BEGIN PRIVATE KEY-----");
  });

  test("a key that does not match the certificate is refused", () => {
    expect(reason(validateManualCertificate({ ...shop, keyPem: wildcard.keyPem }, { host: "shop.acme.test" }))).toBe(
      "The private key does not match the certificate"
    );
  });

  test("a host the certificate does not name is refused", () => {
    expect(reason(validateManualCertificate(shop, { host: "api.acme.test" }))).toBe(
      "The certificate does not cover api.acme.test (it covers shop.acme.test, www.acme.test)"
    );
  });

  test("a wildcard covers one label, never two", () => {
    expect(reason(validateManualCertificate(wildcard, { host: "web.apps.acme.test" }))).toBe("valid");
    expect(reason(validateManualCertificate(wildcard, { host: "a.web.apps.acme.test" }))).toStartWith(
      "The certificate does not cover a.web.apps.acme.test"
    );
  });

  test("an expired certificate, or one not valid yet, is refused", () => {
    const leaf = new X509Certificate(shop.certificatePem);
    const after = new Date(new Date(leaf.validTo).getTime() + DAY_MS);
    expect(reason(validateManualCertificate(shop, { host: "shop.acme.test", now: after }))).toStartWith(
      "The certificate expired on "
    );
    const before = new Date(new Date(leaf.validFrom).getTime() - DAY_MS);
    expect(reason(validateManualCertificate(shop, { host: "shop.acme.test", now: before }))).toStartWith(
      "The certificate is not valid before "
    );
  });

  test("the chain must issue the leaf, in or after the certificate", () => {
    expect(reason(validateManualCertificate({ ...chained, chainPem: intermediatePem }))).toBe("valid");
    const full = validateManualCertificate({ ...chained, certificatePem: chained.certificatePem + intermediatePem });
    expect(full.ok && full.value.certificatePem.match(/BEGIN CERTIFICATE/g)?.length).toBe(2);
    // The root did not issue the intermediate's leaf directly.
    expect(reason(validateManualCertificate({ ...chained, chainPem: pki.caPem + intermediatePem }))).toBe(
      "Certificate 2 of the chain did not issue certificate 1"
    );
  });

  test("PEMs that do not parse give a reason without their content", () => {
    expect(reason(validateManualCertificate({ certificatePem: "nope", keyPem: shop.keyPem }))).toBe(
      "The certificate is not a PEM certificate (-----BEGIN CERTIFICATE-----)"
    );
    const broken = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
    expect(reason(validateManualCertificate({ certificatePem: broken, keyPem: shop.keyPem }))).toBe(
      "Certificate 1 of the certificate does not parse"
    );
    expect(
      reason(
        validateManualCertificate({ ...shop, keyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" })
      )
    ).toBe("The private key does not parse: give an unencrypted PEM private key");
  });
});

describe("tarArchive", () => {
  test("writes ustar entries with their mode, root-owned, padded to 512 bytes", () => {
    const archive = tarArchive([{ name: "a.key.new", content: "secret", mode: 0o600 }], 0);
    expect(archive.length).toBe(512 + 512 + 1024);
    const text = new TextDecoder().decode(archive.subarray(0, 512));
    expect(text.slice(0, 9)).toBe("a.key.new");
    expect(text.slice(100, 107)).toBe("0000600");
    expect(text.slice(257, 262)).toBe("ustar");
    const sum = archive
      .subarray(0, 512)
      .reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    expect(Number.parseInt(text.slice(148, 154), 8)).toBe(sum);
    expect(new TextDecoder().decode(archive.subarray(512, 518))).toBe("secret");
  });
});
