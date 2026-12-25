import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { LEAF_CERTIFICATE_DAYS, agentSubject, controlPlaneSubject } from "@neotamia/ntacorn-contracts";
import {
  CERTIFICATE_BACKDATE_MS,
  certificateMatchesKey,
  createCsr,
  createOpensslCertificateAuthority,
  inspectCertificate,
  isIssuedBy,
} from "@/index";

// Runs the openssl CLI; keys live in a temporary directory removed at the end.
const root = await mkdtemp(join(tmpdir(), "acorn-mtls-ca-"));
afterAll(() => rm(root, { recursive: true, force: true }));

const DAY_MS = 86_400_000;
const instanceId = "0194f5a0-0000-7000-8000-0000000000aa";

describe("openssl certificate authority", () => {
  test("creates the CA once, in mode 0600 files, and reuses it", async () => {
    const dir = join(root, "ca-once");
    const ca = createOpensslCertificateAuthority({ dir });
    const [first, concurrent] = await Promise.all([ca.ensure(), ca.ensure()]);
    expect(concurrent).toEqual(first);

    const info = inspectCertificate(first.caCertificatePem);
    expect(info).toMatchObject({ subject: "NTAcorn instance CA", issuer: "NTAcorn instance CA", isCa: true });
    expect(info.notAfter.getTime() - info.notBefore.getTime()).toBe(3_650 * DAY_MS);
    expect(new X509Certificate(first.caCertificatePem).publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    const modes = await Promise.all([ca.paths.key, ca.paths.certificate].map(async file => (await stat(file)).mode));
    expect(modes.map(mode => mode & 0o777)).toEqual([0o600, 0o600]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);

    // Another instance over the same directory, as after a restart.
    const again = await createOpensslCertificateAuthority({ dir }).ensure();
    expect(again.caCertificatePem).toBe(first.caCertificatePem);
  });

  test("signs an agent CSR as a server certificate with the CA's subject, SANs and validity", async () => {
    const ca = createOpensslCertificateAuthority({ dir: join(root, "ca-sign") });
    const { caCertificatePem } = await ca.ensure();
    const { csrPem, keyPem } = await createCsr({ subject: "agent:asked", sans: ["evil.example.test"] });
    expect(csrPem).toStartWith("-----BEGIN CERTIFICATE REQUEST-----");

    const certificatePem = await ca.signCsr(csrPem, {
      subject: agentSubject("node-2"),
      sans: ["node-2.example.test", "192.0.2.10"],
      days: LEAF_CERTIFICATE_DAYS,
    });
    const info = inspectCertificate(certificatePem);
    // The CSR's own subject and SAN are ignored: the CA decides.
    expect(info).toMatchObject({
      subject: "agent:node-2",
      sans: ["node-2.example.test", "192.0.2.10"],
      issuer: "NTAcorn instance CA",
      isCa: false,
    });
    expect(info.notAfter.getTime() - info.notBefore.getTime()).toBe(90 * DAY_MS + CERTIFICATE_BACKDATE_MS);
    expect(info.fingerprint).toBe(ca.fingerprint(certificatePem));
    expect(isIssuedBy(certificatePem, caCertificatePem)).toBe(true);
    expect(certificateMatchesKey(certificatePem, keyPem)).toBe(true);
    const x509 = new X509Certificate(certificatePem);
    expect(x509.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
    expect(x509.serialNumber).not.toBe(
      new X509Certificate(await ca.signCsr(csrPem, { subject: "agent:node-2", sans: ["a.test"], days: 1 })).serialNumber
    );
  });

  test("issues the control plane client certificate for clientAuth only", async () => {
    const ca = createOpensslCertificateAuthority({ dir: join(root, "ca-client") });
    const { caCertificatePem } = await ca.ensure();
    const { certificatePem, keyPem } = await ca.issueClient(controlPlaneSubject(instanceId));
    expect(inspectCertificate(certificatePem)).toMatchObject({ subject: `control-plane:${instanceId}`, sans: [] });
    expect(new X509Certificate(certificatePem).keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
    expect(certificateMatchesKey(certificatePem, keyPem)).toBe(true);
    expect(isIssuedBy(certificatePem, caCertificatePem)).toBe(true);
  });

  test("backdates notBefore by 5 minutes against clock skew, the expiry still counting from now", async () => {
    const ca = createOpensslCertificateAuthority({ dir: join(root, "ca-backdate") });
    await ca.ensure();
    const { csrPem } = await createCsr({ subject: "agent:x", sans: [] });
    // Certificates hold whole seconds.
    const before = Math.floor(Date.now() / 1000) * 1000;
    const server = inspectCertificate(await ca.signCsr(csrPem, { subject: "agent:x", sans: ["a.test"], days: 30 }));
    const client = inspectCertificate((await ca.issueClient(controlPlaneSubject(instanceId))).certificatePem);
    const after = Date.now();
    expect(CERTIFICATE_BACKDATE_MS).toBe(5 * 60_000);
    for (const [info, days] of [
      [server, 30],
      [client, LEAF_CERTIFICATE_DAYS],
    ] as const) {
      expect(info.notBefore.getTime()).toBeGreaterThanOrEqual(before - CERTIFICATE_BACKDATE_MS);
      expect(info.notBefore.getTime()).toBeLessThanOrEqual(after - CERTIFICATE_BACKDATE_MS);
      expect(info.notAfter.getTime() - info.notBefore.getTime()).toBe(days * DAY_MS + CERTIFICATE_BACKDATE_MS);
    }
    // A node whose clock is 4 minutes behind the control plane already sees both as valid.
    const skewed = Date.now() - 4 * 60_000;
    for (const info of [server, client]) expect(info.notBefore.getTime()).toBeLessThan(skewed);
  });

  test("refuses invalid CSRs, subjects, SANs and durations", async () => {
    const ca = createOpensslCertificateAuthority({ dir: join(root, "ca-refuse") });
    const { csrPem } = await createCsr({ subject: "agent:x", sans: [] });
    // Flips one bit of the public key, so the self-signature no longer verifies.
    const der = Buffer.from(csrPem.replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
    der[der.length - 80] = (der[der.length - 80] ?? 0) ^ 1;
    const tampered = `-----BEGIN CERTIFICATE REQUEST-----\n${der.toString("base64")}\n-----END CERTIFICATE REQUEST-----\n`;
    const refusals = [
      () => ca.signCsr("not a csr", { subject: "agent:x", sans: ["a.test"], days: 90 }),
      () => ca.signCsr(tampered, { subject: "agent:x", sans: ["a.test"], days: 90 }),
      () => ca.signCsr(csrPem, { subject: "agent:x/CN=control-plane:y", sans: ["a.test"], days: 90 }),
      () => ca.signCsr(csrPem, { subject: "agent:x", sans: ["a.test,DNS:b.test"], days: 90 }),
      () => ca.signCsr(csrPem, { subject: "agent:x", sans: [], days: 90 }),
      () => ca.signCsr(csrPem, { subject: "agent:x", sans: ["a.test"], days: 0 }),
      () => ca.issueClient("control-plane:x\nO=evil"),
    ];
    const codes = await Promise.all(
      refusals.map((refusal, index) =>
        refusal().then(
          () => index,
          (error: unknown) => (error as { code?: string }).code
        )
      )
    );
    expect(codes).toEqual(refusals.map(() => "VALIDATION_ERROR"));
  });
});
