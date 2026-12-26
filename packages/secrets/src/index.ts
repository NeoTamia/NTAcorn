// Public API of @neotamia/ntacorn-secrets (lot AA, spec M5 3.2): the external secret providers of
// M5-C on fetch, one subfolder each, the log redactor of M5-D and the per-deployment tmpfs of M5-A.
// The builtin provider lives in the API, on the encrypted variables of the database.
export { createDopplerProvider, type DopplerProviderOptions, type DopplerScope } from "./doppler";
export { createInfisicalProvider, type InfisicalProviderOptions, type InfisicalScope } from "./infisical";
export { createVaultProvider, type VaultProviderOptions, type VaultScope } from "./vault";
export { NO_REDACTION, createRedactor, type Redactor } from "./redact";
export { createSecretFileStore, isTmpfs, type SecretFileStoreOptions } from "./tmpfs";
export type { ProviderOptions } from "./support";
