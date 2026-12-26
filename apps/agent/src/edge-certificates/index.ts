import { AcornError, type AgentManualCertificateBody } from "@neotamia/ntacorn-contracts";
import { createManualCertificateInstaller, validateManualCertificate } from "@neotamia/ntacorn-edge-caddy/certificates";
import { log as defaultLog, type Logger } from "../logger";

// Manual certificates of this node's edge (lot AE, M5-L): `PUT /v1/edge/certificates/:id` writes the
// pair where acorn-caddy reads it, `DELETE` removes it once no route serves it. The control plane
// validated the upload against the domain; the pair is checked again here because a pair Caddy
// cannot load would stop every configuration change of the edge.

export interface EdgeCertificates {
  install(certificateId: string, body: AgentManualCertificateBody): Promise<void>;
  remove(certificateId: string): Promise<void>;
}

export function createEdgeCertificates(options: {
  socketPath?: string | undefined;
  edgeContainer: string;
  log?: Logger | undefined;
}): EdgeCertificates {
  const log = options.log ?? defaultLog;
  const installer = createManualCertificateInstaller({
    socketPath: options.socketPath,
    edgeContainer: options.edgeContainer,
  });
  return {
    async install(certificateId, body) {
      const checked = validateManualCertificate({ certificatePem: body.certificatePem, keyPem: body.keyPem });
      if (!checked.ok) throw new AcornError("CERTIFICATE_INVALID", checked.error);
      await installer.install(certificateId, checked.value);
      log("info", "edge.certificate_installed", {
        certificateId,
        count: body.hosts.length,
        fingerprint: checked.value.fingerprint,
        notAfter: checked.value.notAfter.toISOString(),
      });
    },
    async remove(certificateId) {
      await installer.remove(certificateId);
      log("info", "edge.certificate_removed", { certificateId });
    },
  };
}
