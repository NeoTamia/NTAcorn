// Lot L (NTA-24, spec M2 M2-C, 4.3): the instance CA on the openssl CLI (ECDSA P-256), the agent's
// key and CSR, a mutual TLS `fetch` for the control plane and the TLS server of the agent. No npm
// dependency (openssl is a system CLI), key files in mode 0600, verification never disabled.

export {
  CERTIFICATE_BACKDATE_MS,
  createCsr,
  createOpensslCertificateAuthority,
  generateEcKey,
  type CsrOptions,
  type OpensslCertificateAuthority,
  type OpensslCertificateAuthorityOptions,
} from "./ca";
export {
  certificateFingerprint,
  certificateMatchesKey,
  inspectCertificate,
  isIssuedBy,
  normalizeFingerprint,
  type CertificateInfo,
} from "./certificate";
export { mtlsFetch, type MtlsFetch, type MtlsFetchOptions } from "./fetch";
export { endpointSan } from "./names";
export {
  serveMtls,
  serverTlsOptions,
  type MtlsServer,
  type MtlsServerOptions,
  type ServerTlsInput,
  type ServerTlsOptions,
} from "./server";
