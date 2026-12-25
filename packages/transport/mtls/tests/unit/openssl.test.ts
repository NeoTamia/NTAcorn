import { describe, expect, test } from "bun:test";
import { tlsRejection, verifyPeer } from "@/fetch";
import { endpointSan, sanEntry, subjectAltName } from "@/names";
import { CA_CONFIG, caCertificateArgs, csrArgs, leafExtensions, opensslTime, signArgs, verifyCsrArgs } from "@/openssl";

describe("openssl arguments", () => {
  test("creates the CA as a P-256 key's self-signed CA-only certificate on stdout", () => {
    expect(caCertificateArgs({ keyPath: "/ca/ca.key", commonName: "NTAcorn instance CA", days: 3650 })).toEqual([
      "req",
      "-x509",
      "-new",
      "-key",
      "/ca/ca.key",
      "-sha256",
      "-days",
      "3650",
      "-subj",
      "/CN=NTAcorn instance CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-addext",
      "subjectKeyIdentifier=hash",
    ]);
  });

  test("reads the key of a CSR from stdin and adds the SANs", () => {
    expect(csrArgs({ subject: "agent:node-2", sans: ["Node-2.example.test", "192.0.2.10", "[::1]"] })).toEqual([
      "req",
      "-new",
      "-key",
      "/dev/stdin",
      "-sha256",
      "-subj",
      "/CN=agent:node-2",
      "-addext",
      "subjectAltName=DNS:node-2.example.test,IP:192.0.2.10,IP:::1",
    ]);
    expect(csrArgs({ subject: "control-plane:x", sans: [] })).not.toContain("-addext");
    expect(verifyCsrArgs()).toEqual(["req", "-verify", "-noout", "-in", "/dev/stdin"]);
  });

  test("signs with openssl ca, a forced subject, explicit dates and the CA's own extensions", () => {
    expect(
      signArgs({
        caCertificatePath: "/ca/ca.pem",
        caKeyPath: "/ca/ca.key",
        configPath: "/tmp/x/ca.cnf",
        extensionsPath: "/tmp/x/extensions.cnf",
        subject: "agent:node-2",
        notBefore: new Date("2026-12-26T09:55:00.000Z"),
        notAfter: new Date("2027-03-26T10:00:00.000Z"),
      })
    ).toEqual([
      "ca",
      "-batch",
      "-notext",
      "-config",
      "/tmp/x/ca.cnf",
      "-in",
      "/dev/stdin",
      "-cert",
      "/ca/ca.pem",
      "-keyfile",
      "/ca/ca.key",
      "-md",
      "sha256",
      "-subj",
      "/CN=agent:node-2",
      "-startdate",
      "20261226095500Z",
      "-enddate",
      "20270326100000Z",
      "-extfile",
      "/tmp/x/extensions.cnf",
    ]);
    expect(opensslTime(new Date("2051-01-02T03:04:05.678Z"))).toBe("20510102030405Z");
    // Relative paths only, so no directory name meets openssl's `$` expansion; CSR extensions stay out.
    expect(CA_CONFIG).not.toContain("/tmp");
    expect(CA_CONFIG).toContain("copy_extensions = none");
  });

  test("gives server and client leaves disjoint extended key usages", () => {
    expect(leafExtensions({ usage: "server", sans: ["localhost", "127.0.0.1"] })).toBe(
      [
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature",
        "extendedKeyUsage=serverAuth",
        "subjectKeyIdentifier=hash",
        "authorityKeyIdentifier=keyid",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
        "",
      ].join("\n")
    );
    const client = leafExtensions({ usage: "client", sans: [] });
    expect(client).toContain("extendedKeyUsage=clientAuth");
    expect(client).not.toContain("subjectAltName");
  });

  test("refuses subjects and SANs that could inject openssl fields", () => {
    for (const subject of ["agent:x/O=evil", "a,b", "", "x".repeat(65), "a\nb", "a+CN=b"])
      expect(() => csrArgs({ subject, sans: [] })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    for (const san of ["a.test,DNS:evil.test", "*.example.test", "a b", "", "a\nb"])
      expect(() => sanEntry(san)).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(subjectAltName(["a.test", "A.test", "10.0.0.1"])).toBe("DNS:a.test,IP:10.0.0.1");
  });

  test("takes the SAN of an agent from its endpoint", () => {
    expect(endpointSan("https://node-2.example.test:7443")).toBe("node-2.example.test");
    expect(endpointSan("https://[2001:db8::1]:7443/")).toBe("2001:db8::1");
    expect(() => endpointSan("not a url")).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });
});

describe("peer identity", () => {
  const peer = {
    subject: { CN: "agent:node-2" },
    subjectaltname: "DNS:localhost, IP Address:127.0.0.1",
    fingerprint256: "AB:".repeat(31) + "AB",
  } as unknown as import("node:tls").PeerCertificate;

  test("accepts the expected host, pin and subject", () => {
    expect(verifyPeer("localhost", peer, { pinnedFingerprint: "ab".repeat(32), expectedSubject: "agent:node-2" })).toBe(
      undefined
    );
  });

  test("rejects another host, pin or subject as AGENT_REJECTED", () => {
    for (const [host, expected] of [
      ["other.test", {}],
      ["localhost", { pinnedFingerprint: "cd".repeat(32) }],
      ["localhost", { expectedSubject: "agent:node-3" }],
    ] as const) {
      const error = verifyPeer(host, peer, expected);
      expect(error).toBeInstanceOf(Error);
      expect(tlsRejection(error)).toMatchObject({ code: "AGENT_REJECTED" });
    }
  });

  test("maps TLS error codes to AGENT_REJECTED and leaves network errors alone", () => {
    expect(tlsRejection(Object.assign(new Error("x"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }))).toMatchObject({
      code: "AGENT_REJECTED",
      details: { tlsCode: "SELF_SIGNED_CERT_IN_CHAIN" },
    });
    expect(tlsRejection(Object.assign(new Error("x"), { code: "EPROTO" }))?.code).toBe("AGENT_REJECTED");
    expect(tlsRejection(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBeUndefined();
    expect(tlsRejection(new DOMException("aborted", "AbortError"))).toBeUndefined();
  });
});
