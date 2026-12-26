// @neotamia/ntacorn-edge-caddy/certificates (lot AE, M5-L): validation of uploaded manual
// certificates (node:crypto) and their installation in acorn-caddy through the Docker Engine API.
// Kept out of the main entry, which stays a pure label generator.
export {
  createManualCertificateInstaller,
  tarArchive,
  type ManualCertificateInstaller,
  type ManualCertificateInstallerOptions,
} from "./install";
export {
  coversHost,
  dnsNames,
  validateManualCertificate,
  type ManualCertificatePems,
  type ValidatedCertificate,
  type ValidationOptions,
} from "./validate";
