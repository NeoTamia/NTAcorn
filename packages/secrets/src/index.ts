// Public API of @neotamia/ntacorn-secrets (lot AA, spec M5 3.2): the external secret providers of
// M5-C on fetch, one subfolder each, and the log redactor of M5-D. The builtin provider lives in the
// API, on the encrypted variables of the database. Typed stubs until lot AA.
export { createDopplerProvider, type DopplerProviderOptions, type DopplerScope } from "./doppler";
export { createInfisicalProvider, type InfisicalProviderOptions, type InfisicalScope } from "./infisical";
export { createVaultProvider, type VaultProviderOptions, type VaultScope } from "./vault";
export { createRedactor, type Redactor } from "./redact";
export type { ProviderOptions } from "./support";
