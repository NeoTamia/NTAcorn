import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcornError, manualCertificateRef } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq } from "drizzle-orm";
import { createRepositories, createSecretCipher, toAttachment, type Repositories } from "@/repositories";
import { domainAttachments, manualCertificates } from "@/schema";
import { seedResource } from "./fixtures";

// Repositories of lot AE (M5-L): the manual certificate of a domain, its encrypted key and the
// expiry alerts already sent.

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;
const cipher = createSecretCipher(new Uint8Array(32).fill(7));
const DAY_MS = 86_400_000;

beforeAll(async () => {
  database = await createTestDatabase();
  repositories = createRepositories(database.db, { cipher });
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

const input = (notAfter: Date, id: string = Bun.randomUUIDv7()) => ({
  id,
  hosts: ["shop.example.com"],
  subject: "CN=shop.example.com",
  issuer: "CN=Test CA",
  notBefore: new Date(notAfter.getTime() - 60 * DAY_MS),
  notAfter,
  fingerprint: "b".repeat(64),
  certificatePem: "-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----\n",
  keyPem: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n",
});

async function domain(host = "shop.example.com") {
  const { resourceId, environmentId, projectId } = await seedResource(database.db);
  const attached = await repositories.domains.attach(resourceId, { host, origin: "custom", tls: "manual" });
  return { domain: attached, resourceId, environmentId, projectId };
}

describe("manual certificates (M5-L)", () => {
  test("save stores the key encrypted, points the domain at it and keeps its id on replacement", async () => {
    const { domain: attached } = await domain();
    const first = await repositories.manualCertificates.save(attached.id, input(new Date(Date.now() + 30 * DAY_MS)));
    expect(first).not.toHaveProperty("keyPem");
    const [row] = await database.db.select().from(manualCertificates).where(eq(manualCertificates.id, first.id));
    expect(row?.keyPem).not.toContain("PRIVATE KEY");
    expect(await repositories.manualCertificates.material(first.id)).toEqual({
      certificatePem: input(new Date()).certificatePem,
      keyPem: input(new Date()).keyPem,
    });

    const reloaded = await repositories.domains.findById(attached.id);
    expect(reloaded?.manualCertificateId).toBe(first.id);
    if (!reloaded) throw new Error("domain missing");
    expect(toAttachment(reloaded).manualCertificateRef).toEqual(manualCertificateRef(first.id));

    const later = new Date(Date.now() + 90 * DAY_MS);
    const second = await repositories.manualCertificates.save(attached.id, input(later));
    expect(second.id).toBe(first.id);
    expect(second.notAfter).toEqual(later);
    expect((await repositories.manualCertificates.findByDomain(attached.id))?.notAfter).toEqual(later);
  });

  test("remove drops the certificate and the domain's reference", async () => {
    const { domain: attached } = await domain();
    const saved = await repositories.manualCertificates.save(attached.id, input(new Date(Date.now() + DAY_MS)));
    await repositories.manualCertificates.remove(attached.id);
    expect(await repositories.manualCertificates.findById(saved.id)).toBeNull();
    const [row] = await database.db.select().from(domainAttachments).where(eq(domainAttachments.id, attached.id));
    expect(row?.manualCertificateRef).toBeNull();
  });

  test("a missing domain gives DOMAIN_NOT_FOUND", async () => {
    const failure = await repositories.manualCertificates
      .save(Bun.randomUUIDv7(), input(new Date(Date.now() + DAY_MS)))
      .catch((error: unknown) => error);
    expect((failure as AcornError).code).toBe("DOMAIN_NOT_FOUND");
  });
});

describe("expiry alerts (M5-L)", () => {
  test("candidates read uploaded and probed certificates, with their lineage", async () => {
    const manual = await domain("manual.example.com");
    const soon = new Date(Date.now() + 20 * DAY_MS);
    await repositories.manualCertificates.save(manual.domain.id, input(soon));
    await domain("auto.example.com");
    await repositories.domains.updateCertificate("auto.example.com", {
      status: "valid",
      issuer: "CN=R11, O=Let's Encrypt",
      notAfter: new Date(Date.now() + 10 * DAY_MS),
    });
    const far = await domain("far.example.com");
    await repositories.manualCertificates.save(far.domain.id, input(new Date(Date.now() + 80 * DAY_MS)));

    const candidates = await repositories.certificateAlerts.candidates(new Date(Date.now() + 31 * DAY_MS));
    expect(candidates.map(candidate => candidate.host)).toEqual(["auto.example.com", "manual.example.com"]);
    expect(candidates[1]).toMatchObject({
      domainId: manual.domain.id,
      tls: "manual",
      resourceId: manual.resourceId,
      environmentId: manual.environmentId,
      projectId: manual.projectId,
      manual: { notAfter: soon },
    });
    expect(candidates[0]?.probed).toMatchObject({ status: "valid", issuer: "CN=R11, O=Let's Encrypt" });
  });

  test("a threshold is claimed once per certificate, and released when it could not be sent", async () => {
    const { domain: attached } = await domain();
    const notAfter = new Date(Date.now() + 20 * DAY_MS);
    expect(await repositories.certificateAlerts.claim(attached.id, notAfter, 30)).toBe(true);
    expect(await repositories.certificateAlerts.claim(attached.id, notAfter, 30)).toBe(false);
    // A renewed certificate alerts again.
    expect(await repositories.certificateAlerts.claim(attached.id, new Date(notAfter.getTime() + DAY_MS), 30)).toBe(
      true
    );
    await repositories.certificateAlerts.release(attached.id, notAfter, 30);
    expect(await repositories.certificateAlerts.claim(attached.id, notAfter, 30)).toBe(true);
  });
});
