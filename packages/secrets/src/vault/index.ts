import type { VaultSettings, SecretProvider, SecretProviderScope } from "@neotamia/ntacorn-contracts";
import { notImplemented, untested, type ProviderOptions } from "../support";

// Vault KV v2: a token, or an AppRole login (`POST /v1/auth/<mount>/login`), then `GET /v1/<mount>/data/<path>` of the binding; the ref key is `<field>` or `<sub/path>#<field>`, and `metadata.version` is the version (`?version=` for a pinned ref).
// `fetch` only (M5-C). Errors are SECRET_NOT_FOUND or SECRET_PROVIDER_UNAVAILABLE, never with a value
// or a credential in their message.

export type VaultScope = Extract<SecretProviderScope, { kind: "vault" }>;
export type VaultProviderOptions = ProviderOptions<VaultSettings, VaultScope>;

/** Stub until lot AA. */
export function createVaultProvider(_options: VaultProviderOptions): SecretProvider {
  return {
    kind: "vault",
    resolve: async () => notImplemented("The vault provider"),
    test: async () => untested("vault"),
  };
}
