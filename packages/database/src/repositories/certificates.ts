import {
  AcornError,
  type CertificateStatus,
  type DomainOrigin,
  type ManualCertificate,
  type TlsStrategy,
} from "@neotamia/ntacorn-contracts";
import { and, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import type { Database } from "../client";
import { certificateExpiryAlerts, domainAttachments, environments, manualCertificates, resources } from "../schema";
import { productionSecretContext, type SecretCipher } from "./cipher";

// Repositories of lot AE (spec M5 3.2, M5-L): the manual certificate of a domain, its key encrypted
// with the instance cipher (productionSecretContext), and the expiry alerts already sent.

export interface ManualCertificateInput {
  /** The id of a new certificate; a replacement keeps the stored one. */
  id: string;
  hosts: string[];
  subject: string;
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  fingerprint: string;
  /** Leaf then chain. */
  certificatePem: string;
  /** Clear: the repository encrypts it. */
  keyPem: string;
}

export interface ManualCertificateRepository {
  findByDomain(domainId: string): Promise<ManualCertificate | null>;
  findById(certificateId: string): Promise<ManualCertificate | null>;
  /**
   * Replaces the domain's certificate, keeping its id, and points the domain at it
   * (`manualCertificateId`). DOMAIN_NOT_FOUND when the domain is gone.
   */
  save(domainId: string, input: ManualCertificateInput): Promise<ManualCertificate>;
  remove(domainId: string): Promise<void>;
  /** The PEMs, key decrypted, for the agent only. */
  material(certificateId: string): Promise<{ certificatePem: string; keyPem: string } | null>;
  expiringBefore(date: Date): Promise<ManualCertificate[]>;
}

/** A domain whose certificate ends before the date the expiry job asked about (M5-L). */
export interface CertificateExpiryCandidate {
  domainId: string;
  host: string;
  origin: DomainOrigin;
  /** The domain's own strategy; absent: inherited. */
  tls?: TlsStrategy | undefined;
  resourceId: string;
  environmentId: string;
  projectId: string;
  /** The uploaded certificate, for the `manual` strategy. */
  manual?: { certificateId: string; notAfter: Date } | undefined;
  /** What the probes of NTA-84 last saw, for the `auto_*` strategies. */
  probed?: { status: CertificateStatus; issuer?: string | undefined; notAfter: Date } | undefined;
}

export interface CertificateAlertRepository {
  /** Domains whose uploaded or probed certificate ends before `date`. */
  candidates(date: Date): Promise<CertificateExpiryCandidate[]>;
  /** Records the alert of a threshold; false when it was already sent (or is being sent). */
  claim(domainId: string, notAfter: Date, thresholdDays: number): Promise<boolean>;
  /** Drops a claim whose alert could not be sent, so that the next run sends it. */
  release(domainId: string, notAfter: Date, thresholdDays: number): Promise<void>;
}

type CertificateRow = typeof manualCertificates.$inferSelect;

function toManualCertificate(row: CertificateRow): ManualCertificate {
  return {
    id: row.id,
    domainId: row.domainId,
    hosts: row.hosts,
    subject: row.subject,
    issuer: row.issuer,
    notBefore: row.notBefore,
    notAfter: row.notAfter,
    fingerprint: row.fingerprint,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const NO_KEY = "Manual certificates need an instance key (ACORN_SECRET_KEY_FILE)";
const keyContext = (certificateId: string) => productionSecretContext("manual_certificates", certificateId, "key_pem");

export function createManualCertificateRepository(
  db: Database,
  cipher: SecretCipher | undefined
): ManualCertificateRepository {
  const one = async (where: ReturnType<typeof eq>) => {
    const [row] = await db.select().from(manualCertificates).where(where).limit(1);
    return row ?? null;
  };
  return {
    async findByDomain(domainId) {
      const row = await one(eq(manualCertificates.domainId, domainId));
      return row ? toManualCertificate(row) : null;
    },
    async findById(certificateId) {
      const row = await one(eq(manualCertificates.id, certificateId));
      return row ? toManualCertificate(row) : null;
    },
    async save(domainId, input) {
      if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
      return db.transaction(async tx => {
        const [domain] = await tx
          .select({ id: domainAttachments.id })
          .from(domainAttachments)
          .where(eq(domainAttachments.id, domainId))
          .for("update");
        if (!domain) throw new AcornError("DOMAIN_NOT_FOUND", `Domain ${domainId} not found`);
        const [existing] = await tx
          .select({ id: manualCertificates.id })
          .from(manualCertificates)
          .where(eq(manualCertificates.domainId, domainId));
        const id = existing?.id ?? input.id;
        const values = {
          hosts: input.hosts,
          subject: input.subject,
          issuer: input.issuer,
          notBefore: input.notBefore,
          notAfter: input.notAfter,
          fingerprint: input.fingerprint,
          certificatePem: input.certificatePem,
          // The id is part of the associated data: a key copied to another row does not decrypt.
          keyPem: cipher.encrypt(input.keyPem, keyContext(id)),
        };
        const [row] = existing
          ? await tx
              .update(manualCertificates)
              .set({ ...values, updatedAt: new Date() })
              .where(eq(manualCertificates.id, id))
              .returning()
          : await tx
              .insert(manualCertificates)
              .values({ id, domainId, ...values })
              .returning();
        if (!row) throw new AcornError("INTERNAL_ERROR", `The certificate of domain ${domainId} was not saved`);
        await tx
          .update(domainAttachments)
          .set({ manualCertificateRef: id, updatedAt: new Date() })
          .where(eq(domainAttachments.id, domainId));
        return toManualCertificate(row);
      });
    },
    async remove(domainId) {
      await db.transaction(async tx => {
        await tx.delete(manualCertificates).where(eq(manualCertificates.domainId, domainId));
        await tx
          .update(domainAttachments)
          .set({ manualCertificateRef: null, updatedAt: new Date() })
          .where(eq(domainAttachments.id, domainId));
      });
    },
    async material(certificateId) {
      const row = await one(eq(manualCertificates.id, certificateId));
      if (!row) return null;
      if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
      return { certificatePem: row.certificatePem, keyPem: cipher.decrypt(row.keyPem, keyContext(row.id)) };
    },
    async expiringBefore(date) {
      const rows = await db
        .select()
        .from(manualCertificates)
        .where(lt(manualCertificates.notAfter, date))
        .orderBy(manualCertificates.notAfter);
      return rows.map(toManualCertificate);
    },
  };
}

const alertKey = (domainId: string, notAfter: Date, thresholdDays: number) =>
  and(
    eq(certificateExpiryAlerts.domainId, domainId),
    eq(certificateExpiryAlerts.notAfter, notAfter),
    eq(certificateExpiryAlerts.thresholdDays, thresholdDays)
  );

export function createCertificateAlertRepository(db: Database): CertificateAlertRepository {
  return {
    async candidates(date) {
      const rows = await db
        .select({
          domainId: domainAttachments.id,
          host: domainAttachments.host,
          origin: domainAttachments.origin,
          tls: domainAttachments.tlsStrategy,
          certStatus: domainAttachments.certStatus,
          certIssuer: domainAttachments.certIssuer,
          certNotAfter: domainAttachments.certNotAfter,
          resourceId: resources.id,
          environmentId: environments.id,
          projectId: environments.projectId,
          manualId: manualCertificates.id,
          manualNotAfter: manualCertificates.notAfter,
        })
        .from(domainAttachments)
        .innerJoin(resources, eq(resources.id, domainAttachments.resourceId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .leftJoin(manualCertificates, eq(manualCertificates.domainId, domainAttachments.id))
        .where(
          and(
            sql`${resources.status} <> 'deleting'`,
            or(
              lt(manualCertificates.notAfter, date),
              and(isNotNull(domainAttachments.certNotAfter), lt(domainAttachments.certNotAfter, date))
            )
          )
        )
        .orderBy(domainAttachments.host);
      return rows.map(row => ({
        domainId: row.domainId,
        host: row.host,
        origin: row.origin as DomainOrigin,
        ...(row.tls ? { tls: row.tls as TlsStrategy } : {}),
        resourceId: row.resourceId,
        environmentId: row.environmentId,
        projectId: row.projectId,
        ...(row.manualId && row.manualNotAfter
          ? { manual: { certificateId: row.manualId, notAfter: row.manualNotAfter } }
          : {}),
        ...(row.certNotAfter
          ? {
              probed: {
                status: row.certStatus as CertificateStatus,
                ...(row.certIssuer ? { issuer: row.certIssuer } : {}),
                notAfter: row.certNotAfter,
              },
            }
          : {}),
      }));
    },
    async claim(domainId, notAfter, thresholdDays) {
      const inserted = await db
        .insert(certificateExpiryAlerts)
        .values({ domainId, notAfter, thresholdDays })
        .onConflictDoNothing()
        .returning({ domainId: certificateExpiryAlerts.domainId });
      return inserted.length > 0;
    },
    async release(domainId, notAfter, thresholdDays) {
      await db.delete(certificateExpiryAlerts).where(alertKey(domainId, notAfter, thresholdDays));
    },
  };
}

export function createCertificateRepositories(db: Database, cipher: SecretCipher | undefined) {
  return {
    manualCertificates: createManualCertificateRepository(db, cipher),
    certificateAlerts: createCertificateAlertRepository(db),
  };
}
