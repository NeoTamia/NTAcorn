import { describe, expect, test } from "bun:test";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { certificateFingerprint, inspectCertificate, normalizeFingerprint, parseSubjectAltName } from "@/certificate";

// Self-signed fixture (no key kept). Its fingerprint comes from
// `openssl x509 -outform DER | sha256sum`, independently of node:crypto.
const FIXTURE = `-----BEGIN CERTIFICATE-----
MIIBezCCASCgAwIBAgICEjQwCgYIKoZIzj0EAwIwGDEWMBQGA1UEAwwNYWdlbnQ6
Zml4dHVyZTAgFw0yNjEyMjUxODMyMzdaGA8yMTI2MTIwMTE4MzIzN1owGDEWMBQG
A1UEAwwNYWdlbnQ6Zml4dHVyZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABI1e
W6NJdC7t5blqBmHOEksZCcljI748dT9v4lQjpfYvX6J63zm3PojzITeHSP0HSdlN
wQKDkqXKxo08onLTESGjWDBWMB0GA1UdDgQWBBSfR5lLdqELhigDasld+AFm55li
QTAPBgNVHRMBAf8EBTADAQH/MCQGA1UdEQQdMBuCE25vZGUtMi5leGFtcGxlLnRl
c3SHBMAAAgowCgYIKoZIzj0EAwIDSQAwRgIhAIv9CvwnZDdovkL9gbu1Z+uNq7RR
8BU04iXD4SODLM/SAiEAmavEfMES3OpFQ7hQKbw2fttKq9EKJuqDFPWo2Mn0Ox8=
-----END CERTIFICATE-----
`;
const FIXTURE_FINGERPRINT = "40594f5d8f0a23f7b3441c335e5c80b022a5d7dacbbe3523f4127144aeb53952";

describe("certificates", () => {
  test("fingerprints a known certificate as the SHA-256 of its DER, lowercase hex", () => {
    expect(certificateFingerprint(FIXTURE)).toBe(FIXTURE_FINGERPRINT);
  });

  test("reads subject, SANs, issuer, validity and fingerprint", () => {
    expect(inspectCertificate(FIXTURE)).toEqual({
      subject: "agent:fixture",
      sans: ["node-2.example.test", "192.0.2.10"],
      issuer: "agent:fixture",
      notBefore: new Date("2026-12-25T18:32:37Z"),
      notAfter: new Date("2126-12-01T18:32:37Z"),
      fingerprint: FIXTURE_FINGERPRINT,
      isCa: true,
    });
  });

  test("refuses what is not a PEM certificate", () => {
    expect(() => inspectCertificate("hello")).toThrow(AcornError);
    expect(() => certificateFingerprint(FIXTURE.replace("MIIBez", "AAAAez"))).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" })
    );
  });

  test("normalizes colon-separated fingerprints and refuses other lengths", () => {
    const colons = FIXTURE_FINGERPRINT.toUpperCase().match(/../g)?.join(":") ?? "";
    expect(normalizeFingerprint(colons)).toBe(FIXTURE_FINGERPRINT);
    expect(() => normalizeFingerprint("abcd")).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });

  test("keeps only DNS and IP entries of a subjectAltName", () => {
    expect(parseSubjectAltName("DNS:a.test, IP Address:::1, email:x@y.test, URI:https://z")).toEqual(["a.test", "::1"]);
    expect(parseSubjectAltName(undefined)).toEqual([]);
  });
});
