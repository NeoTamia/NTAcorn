import {
  AcornError,
  type ManualCertificate,
  type Principal,
  type UploadManualCertificate,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

// Manual certificates of a domain (lot AE, spec M5 3.2, M5-L): validation at upload, storage
// through `repositories.manualCertificates`, delivery to the agent of the domain's server, and the
// daily expiry alerts. Answers 501 until AE.

const later = (what: string): never => {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AE)`);
};

export interface CertificateService {
  get(principal: Principal, domainId: string): Promise<ManualCertificate>;
  /** CERTIFICATE_INVALID when the PEMs do not parse, the key does not match or the host is not covered. */
  upload(principal: Principal, domainId: string, input: UploadManualCertificate): Promise<ManualCertificate>;
  remove(principal: Principal, domainId: string): Promise<{ status: "accepted" }>;
}

export function createCertificateService(_dependencies: ControlPlaneDependencies): CertificateService {
  return {
    get: async () => later("Reading a manual certificate"),
    upload: async () => later("Uploading a manual certificate"),
    remove: async () => later("Removing a manual certificate"),
  };
}
