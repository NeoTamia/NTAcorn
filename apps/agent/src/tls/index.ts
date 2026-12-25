// TLS of the agent. pki.ts stands in for @neotamia/ntacorn-transport-mtls (lot L) with the same
// signatures: once L merges, re-export `createCsr`, `inspectCertificate` and `serverTlsOptions`
// from it here and drop pki.ts (keeping `certificateMatchesKey` and `isIssuedBy` if L has none).
export {
  certificateMatchesKey,
  createCsr,
  inspectCertificate,
  isIssuedBy,
  serverTlsOptions,
  type CertificateInfo,
  type CsrOptions,
  type ServerTlsInput,
  type ServerTlsOptions,
} from "./pki";
export { startMtlsServer, type MtlsServer, type MtlsServerOptions } from "./server";
