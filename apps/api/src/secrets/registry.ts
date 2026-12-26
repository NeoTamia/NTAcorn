import {
  AcornError,
  BUILTIN_SECRET_PROVIDER,
  type SecretProvider,
  type SecretProviderConfig,
  type SecretProviderRegistry,
  type SecretProviderScope,
  type SecretProviderSettings,
} from "@neotamia/ntacorn-contracts";
import type { Repositories } from "@neotamia/ntacorn-database";
import { createDopplerProvider } from "@neotamia/ntacorn-secrets/doppler";
import { createInfisicalProvider } from "@neotamia/ntacorn-secrets/infisical";
import { createVaultProvider } from "@neotamia/ntacorn-secrets/vault";
import { createBuiltinProvider } from "./builtin";

// The SecretProviderRegistry of the control plane (lot AA): `acorn` is the builtin provider, any
// other SecretRef provider the id of a SecretProviderConfig, built from its decrypted settings and
// reading the scope of the environment's binding. A provider without a binding for the project
// refuses, so a reference only reaches what an owner bound to that project.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SecretProviderRegistryOptions {
  repositories: Pick<Repositories, "secretProviders" | "variables" | "environments" | "resources">;
  /** Whether the instance has its key: the builtin provider needs it. Default true. */
  hasInstanceKey?: boolean | undefined;
  /** Tests: the fake servers of test-utils. Default the global fetch. */
  fetch?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

export interface ApiSecretProviderRegistry extends SecretProviderRegistry {
  /** The provider of a configuration, for `test()`. */
  providerFor(config: SecretProviderConfig): Promise<SecretProvider>;
}

const unavailable = (message: string, providerId: string) =>
  new AcornError("SECRET_PROVIDER_UNAVAILABLE", message, { providerId });

/** The non-secret address of a provider's settings, the only part the API shows. */
export function endpointOf(settings: SecretProviderSettings): string | undefined {
  switch (settings.kind) {
    case "infisical":
      return settings.siteUrl ?? "https://app.infisical.com";
    case "doppler":
      return settings.apiUrl ?? "https://api.doppler.com";
    case "vault":
      return settings.address;
    case "builtin":
      return undefined;
  }
}

export function createSecretProviderRegistry(options: SecretProviderRegistryOptions): ApiSecretProviderRegistry {
  const { repositories } = options;
  const builtin = createBuiltinProvider(repositories, options.hasInstanceKey ?? true);
  const transport = { fetch: options.fetch, timeoutMs: options.timeoutMs };

  async function providerFor(config: SecretProviderConfig): Promise<SecretProvider> {
    if (config.kind === "builtin") return builtin;
    const settings = await repositories.secretProviders.settings(config.id);
    if (!settings || settings.kind !== config.kind)
      throw unavailable(`Secret provider ${config.name} has no valid settings`, config.id);
    const scopeFor = async <Kind extends SecretProviderScope["kind"]>(kind: Kind, environmentId: string) => {
      const binding = await repositories.secretProviders.bindingFor(config.id, environmentId);
      return binding?.scope.kind === kind ? (binding.scope as Extract<SecretProviderScope, { kind: Kind }>) : null;
    };
    switch (settings.kind) {
      case "infisical":
        return createInfisicalProvider({ settings, scopeFor: id => scopeFor("infisical", id), ...transport });
      case "doppler":
        return createDopplerProvider({ settings, scopeFor: id => scopeFor("doppler", id), ...transport });
      case "vault":
        return createVaultProvider({ settings, scopeFor: id => scopeFor("vault", id), ...transport });
    }
  }

  return {
    providerFor,
    async forRef(ref) {
      if (ref.provider === BUILTIN_SECRET_PROVIDER) return builtin;
      const config = UUID.test(ref.provider) ? await repositories.secretProviders.findById(ref.provider) : null;
      if (!config) throw unavailable("Unknown secret provider", ref.provider);
      return providerFor(config);
    },
  };
}
