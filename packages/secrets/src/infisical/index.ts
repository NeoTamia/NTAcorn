import type { InfisicalSettings, SecretProvider, SecretProviderScope } from "@neotamia/ntacorn-contracts";
import { notImplemented, untested, type ProviderOptions } from "../support";

// Infisical (NTA-33): Universal Auth login of the machine identity (`POST /api/v1/auth/universal-auth/login`, token cached until it expires), then `GET /api/v3/secrets/raw/<name>` with the workspace, environment and path of the binding. The secret version is the provider version.
// `fetch` only (M5-C). Errors are SECRET_NOT_FOUND or SECRET_PROVIDER_UNAVAILABLE, never with a value
// or a credential in their message.

export type InfisicalScope = Extract<SecretProviderScope, { kind: "infisical" }>;
export type InfisicalProviderOptions = ProviderOptions<InfisicalSettings, InfisicalScope>;

/** Stub until lot AA. */
export function createInfisicalProvider(_options: InfisicalProviderOptions): SecretProvider {
  return {
    kind: "infisical",
    resolve: async () => notImplemented("The infisical provider"),
    test: async () => untested("infisical"),
  };
}
