import type { DopplerSettings, SecretProvider, SecretProviderScope } from "@neotamia/ntacorn-contracts";
import { notImplemented, untested, type ProviderOptions } from "../support";

// Doppler: the service token as Bearer, `GET /v3/configs/config/secret?project&config&name` of the binding. Doppler gives no version: the snapshot keeps an HMAC fingerprint (M5-B).
// `fetch` only (M5-C). Errors are SECRET_NOT_FOUND or SECRET_PROVIDER_UNAVAILABLE, never with a value
// or a credential in their message.

export type DopplerScope = Extract<SecretProviderScope, { kind: "doppler" }>;
export type DopplerProviderOptions = ProviderOptions<DopplerSettings, DopplerScope>;

/** Stub until lot AA. */
export function createDopplerProvider(_options: DopplerProviderOptions): SecretProvider {
  return {
    kind: "doppler",
    resolve: async () => notImplemented("The doppler provider"),
    test: async () => untested("doppler"),
  };
}
