import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AcornError,
  type CertificateExpiryAlert,
  type ManualCertificate,
  type UploadManualCertificate,
} from "@neotamia/ntacorn-contracts";
import { run } from "@/cli";
import { writeConfig } from "@/config";
import { makeIo, withHome } from "./support/fake-api";
import { TOKEN, addResource, createInMemoryApi, createState, type FakeState } from "./support/fake-control-plane";

// `acorn domain certificate` (lot AE, M5-L) and `acorn domain certificates check` (NTA-105) against
// the API app in memory: the certificate service is a stand-in that records what the CLI sent.

const quiet = [spyOn(console, "info"), spyOn(console, "error")];
beforeAll(() => quiet.forEach(spy => spy.mockImplementation(() => {})));
afterAll(() => quiet.forEach(spy => spy.mockRestore()));

const NOW = new Date("2026-12-26T10:00:00.000Z");
const CERTIFICATE_ID = "0194f5a0-0000-7000-8000-00000000c001";

function setup(state: FakeState) {
  const environment = state.environments[0];
  if (!environment) throw new Error("the fake state has an environment");
  const resource = addResource(state, environment.id, "web");
  const domain = {
    id: "0194f5a0-0000-7000-8000-00000000d001",
    resourceId: resource.id,
    host: "shop.example.com",
    origin: "custom" as const,
    tls: "manual" as const,
    primary: false,
    redirectPermanent: true,
    certificate: { status: "pending" as const },
    createdAt: NOW,
    updatedAt: NOW,
  };
  state.domains.push(domain);
  const uploads: UploadManualCertificate[] = [];
  let stored: ManualCertificate | undefined;
  /** What the next expiry checks answer, one list per check. */
  const expiryChecks: CertificateExpiryAlert[][] = [];
  const certificates = {
    async get() {
      if (!stored) throw new AcornError("NOT_FOUND", "This domain has no manual certificate");
      return stored;
    },
    async upload(_principal: unknown, domainId: string, input: UploadManualCertificate) {
      if (!input.certificatePem.includes("BEGIN CERTIFICATE"))
        throw new AcornError("CERTIFICATE_INVALID", "The certificate is not a PEM certificate");
      uploads.push(input);
      stored = {
        id: CERTIFICATE_ID,
        domainId,
        hosts: [domain.host],
        subject: "CN=shop.example.com",
        issuer: "CN=Test CA",
        notBefore: NOW,
        notAfter: new Date("2027-01-15T10:00:00.000Z"),
        fingerprint: "c".repeat(64),
        createdAt: NOW,
        updatedAt: NOW,
      };
      return stored;
    },
    async remove() {
      stored = undefined;
      return { status: "accepted" as const };
    },
    async checkExpiry() {
      return { items: expiryChecks.shift() ?? [] };
    },
  };
  return { domain, uploads, certificates, expiryChecks };
}

async function session(
  body: (
    acorn: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>,
    home: string,
    context: ReturnType<typeof setup>
  ) => Promise<void>
) {
  await withHome(async home => {
    const state = createState();
    const context = setup(state);
    const fetcher = createInMemoryApi(state, { certificates: context.certificates });
    await writeConfig(home, { url: "http://acorn.test", token: TOKEN });
    const acorn = async (...argv: string[]) => {
      const io = makeIo({ home, fetcher });
      const code = await run(argv, io);
      return { code, out: io.output(), err: io.errors() };
    };
    await body(acorn, home, context);
  });
}

describe("acorn domain certificate", () => {
  test("uploads the PEM files, then shows the certificate and removes it", () =>
    session(async (acorn, home, { uploads }) => {
      const cert = join(home, "shop.crt");
      const key = join(home, "shop.key");
      const chain = join(home, "chain.crt");
      await writeFile(cert, "-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----\n");
      await writeFile(key, "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n");
      await writeFile(chain, "-----BEGIN CERTIFICATE-----\nintermediate\n-----END CERTIFICATE-----\n");

      const uploaded = await acorn(
        "domain",
        "certificate",
        "web",
        "shop.example.com",
        "--cert",
        cert,
        "--key",
        key,
        "--chain",
        chain
      );
      expect(uploaded.code).toBe(0);
      expect(uploaded.out).toContain("Uploaded the manual certificate of shop.example.com.");
      expect(uploaded.out).toContain("2027-01-15T10:00:00Z");
      expect(uploaded.out).not.toContain("PRIVATE KEY");
      expect(uploads[0]).toEqual({
        certificatePem: "-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----\n",
        keyPem: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n",
        chainPem: "-----BEGIN CERTIFICATE-----\nintermediate\n-----END CERTIFICATE-----\n",
      });

      const shown = await acorn("--json", "domain", "certificate", "web", "shop.example.com");
      expect(JSON.parse(shown.out)).toMatchObject({ id: CERTIFICATE_ID, hosts: ["shop.example.com"] });

      expect((await acorn("domain", "certificate", "web", "shop.example.com", "--remove")).out).toBe(
        "Removed the manual certificate of shop.example.com.\n"
      );
      const missing = await acorn("domain", "certificate", "web", "shop.example.com");
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("This domain has no manual certificate");
    }));

  test("reports the API's reason for an invalid certificate, and usage errors", () =>
    session(async (acorn, home) => {
      const bad = join(home, "bad.crt");
      await writeFile(bad, "not a certificate");
      const invalid = await acorn("domain", "certificate", "web", "shop.example.com", "--cert", bad, "--key", bad);
      expect(invalid.code).toBe(1);
      expect(invalid.err).toContain("The certificate is not a PEM certificate");

      expect((await acorn("domain", "certificate", "web", "shop.example.com", "--cert", bad)).code).toBe(2);
      expect((await acorn("domain", "certificate", "web", "shop.example.com", "--remove", "--key", bad)).code).toBe(2);
      expect((await acorn("domain", "certificate", "web", "other.example.com")).err).toContain(
        'Domain "other.example.com" is not attached to web.'
      );
      expect(
        (await acorn("domain", "certificate", "web", "shop.example.com", "--cert", join(home, "none"), "--key", bad))
          .err
      ).toContain("Cannot read the certificate file");
    }));
});

describe("acorn domain certificates check", () => {
  test("lists the alerts the check sent, then says when it sent none", () =>
    session(async (acorn, _home, { domain, expiryChecks }) => {
      expiryChecks.push([
        {
          domainId: domain.id,
          host: domain.host,
          strategy: "manual",
          thresholdDays: 14,
          daysLeft: 10,
          notAfter: new Date("2027-01-05T10:00:00.000Z"),
        },
      ]);
      const sent = await acorn("domain", "certificates", "check");
      expect(sent.code).toBe(0);
      expect(sent.out).toContain("HOST");
      expect(sent.out).toMatch(/shop\.example\.com\s+manual\s+2027-01-05T10:00:00Z\s+10\s+J-14/);

      const none = await acorn("--json", "domain", "certificates", "check");
      expect(JSON.parse(none.out)).toEqual({ items: [] });
      expect((await acorn("domain", "certificates", "check")).out).toBe(
        "No certificate reached a new expiry threshold: no alert sent.\n"
      );
      expect((await acorn("domain", "certificates", "check", "extra")).code).toBe(2);
    }));
});
