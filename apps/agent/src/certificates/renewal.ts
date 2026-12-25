import { AcornError, type CertificateCsrResponse, type InstalledCertificate } from "@neotamia/ntacorn-contracts";
import {
  certificateMatchesKey,
  createCsr,
  endpointSan,
  inspectCertificate,
  isIssuedBy,
} from "@neotamia/ntacorn-transport-mtls";
import { silentLog, type Logger } from "../logger";
import type { AgentIdentity, IdentityStore } from "./identity";

// Renewal of the agent certificate, driven by the control plane (spec M2 4.3): `POST
// /v1/certificate/csr` makes a new key, kept on the node (pending-key.pem, 0600), and returns its
// CSR; `PUT /v1/certificate` installs the certificate the CA signed for it, after checking it, and
// swaps the TLS identity of the server for the next handshakes.

export interface CertificateRenewal {
  createCsr(): Promise<CertificateCsrResponse>;
  install(certificatePem: string): Promise<InstalledCertificate>;
}

export interface CertificateRenewalOptions {
  store: IdentityStore;
  /** The identity in use. */
  current(): AgentIdentity;
  /** Called with the new identity once it is saved: the server swaps its certificate. */
  onInstalled(identity: AgentIdentity): void;
  log?: Logger | undefined;
}

export function createCertificateRenewal(options: CertificateRenewalOptions): CertificateRenewal {
  const log = options.log ?? silentLog;
  return {
    async createCsr() {
      const current = options.current();
      const info = inspectCertificate(current.certificatePem);
      // Same subject and names as the certificate in use; the CA decides what it signs anyway.
      const sans = info.sans.length > 0 ? info.sans : [endpointSan(current.state.endpoint)];
      const { csrPem, keyPem } = await createCsr({ subject: info.subject, sans });
      await options.store.savePendingKey(keyPem);
      log("info", "agent.renewal_requested", { serverId: current.state.serverId });
      return { csrPem };
    },

    async install(certificatePem) {
      const pendingKey = await options.store.loadPendingKey();
      if (pendingKey === null)
        throw new AcornError("VALIDATION_ERROR", "No certificate request is pending on this agent");
      const current = options.current();
      if (!isIssuedBy(certificatePem, current.caPem))
        throw new AcornError("VALIDATION_ERROR", "The certificate was not issued by the instance CA");
      if (!certificateMatchesKey(certificatePem, pendingKey))
        throw new AcornError("VALIDATION_ERROR", "The certificate does not match the pending certificate request");
      const info = inspectCertificate(certificatePem);
      if (info.notAfter.getTime() <= Date.now())
        throw new AcornError("VALIDATION_ERROR", "The certificate is already expired");
      const next = await options.store.promote(certificatePem);
      options.onInstalled(next);
      log("info", "agent.certificate_installed", {
        serverId: current.state.serverId,
        fingerprint: info.fingerprint,
        notAfter: info.notAfter.toISOString(),
      });
      return { fingerprint: info.fingerprint, notAfter: info.notAfter.toISOString() };
    },
  };
}

/**
 * Completes a renewal a crash interrupted between its two writes: the new certificate is on disk
 * with the old key, and the pending key matches it.
 */
export async function recoverRenewal(store: IdentityStore, identity: AgentIdentity): Promise<AgentIdentity> {
  if (certificateMatchesKey(identity.certificatePem, identity.keyPem)) return identity;
  const pendingKey = await store.loadPendingKey();
  if (pendingKey !== null && certificateMatchesKey(identity.certificatePem, pendingKey))
    return store.promote(identity.certificatePem);
  throw new Error(`The agent certificate in ${store.dir} does not match its key: remove the directory and join again`);
}
