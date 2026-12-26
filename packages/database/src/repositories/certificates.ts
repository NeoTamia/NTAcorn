import type { ManualCertificate } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "./support";

// Repositories of lot AE (spec M5 3.2, M5-L): manual certificates. A typed proxy that throws
// NOT_IMPLEMENTED until AE implements it; keys are encrypted (productionSecretContext).

export interface ManualCertificateInput {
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
  /** Replaces the domain's certificate. */
  save(domainId: string, input: ManualCertificateInput): Promise<ManualCertificate>;
  remove(domainId: string): Promise<void>;
  /** The PEMs, key decrypted, for the agent only. */
  material(certificateId: string): Promise<{ certificatePem: string; keyPem: string } | null>;
  expiringBefore(date: Date): Promise<ManualCertificate[]>;
}

export function createCertificateRepositories() {
  return { manualCertificates: notImplemented<ManualCertificateRepository>("manualCertificates") };
}
