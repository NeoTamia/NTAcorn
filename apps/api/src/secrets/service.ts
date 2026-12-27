import {
  AcornError,
  DEFAULT_ORGANIZATION_ID,
  validateSecretProviderSettings,
  type CreateSecretProvider,
  type CreateSecretProviderBinding,
  type DeploymentSecretVersionList,
  type Authorizer,
  type Principal,
  type SecretProviderBinding,
  type SecretProviderBindingList,
  type SecretProviderConfig,
  type SecretProviderList,
  type SecretProviderTestResult,
  type UpdateSecretProvider,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";
import { createSecretProviderRegistry, endpointOf, type ApiSecretProviderRegistry } from "./registry";

// Secret providers of the organization and the frozen secrets of a deployment (lot AA, spec M5
// 3.2), on `repositories.secretProviders` and `repositories.deploymentSecrets`. Settings go in
// encrypted and never come out: the views carry the provider's endpoint only, a test answers with
// issues, and a deployment shows the versions of its secrets, never their values.

export interface SecretService {
  list(principal: Principal): Promise<SecretProviderList>;
  get(principal: Principal, providerId: string): Promise<SecretProviderConfig>;
  create(principal: Principal, input: CreateSecretProvider): Promise<SecretProviderConfig>;
  update(principal: Principal, providerId: string, input: UpdateSecretProvider): Promise<SecretProviderConfig>;
  remove(principal: Principal, providerId: string): Promise<{ status: "accepted" }>;
  /** Checks the credentials without reading a value. */
  test(principal: Principal, providerId: string): Promise<SecretProviderTestResult>;
  bindings(principal: Principal, providerId: string): Promise<SecretProviderBindingList>;
  bind(principal: Principal, providerId: string, input: CreateSecretProviderBinding): Promise<SecretProviderBinding>;
  unbind(principal: Principal, providerId: string, bindingId: string): Promise<{ status: "accepted" }>;
  /** Versions of the secrets a deployment runs with (M5-B), never their values. */
  deploymentSecrets(deploymentId: string): Promise<DeploymentSecretVersionList>;
}

const orgOf = (principal: Principal): string => principal.orgId ?? DEFAULT_ORGANIZATION_ID;

function invalid(issues: { path: string; message: string }[]): never {
  const first = issues[0];
  throw new AcornError("VALIDATION_ERROR", `${first?.path ?? ""}: ${first?.message ?? "invalid"}`, {
    path: first?.path ?? "",
  });
}

export interface SecretServiceOptions {
  registry?: ApiSecretProviderRegistry | undefined;
  /**
   * Who may read a provider's endpoint (security review L9): `manageInstance`. Without it (a
   * control plane built for its routes alone), endpoints are never shown in a list or a read.
   */
  authorizer?: Pick<Authorizer, "can"> | undefined;
}

export function createSecretService(
  dependencies: ControlPlaneDependencies,
  options: SecretServiceOptions = {}
): SecretService {
  const registryOverride = options.registry;
  /** A list or a read shows the endpoint (Vault address, Infisical site) to owners only. */
  const shown = (principal: Principal, provider: SecretProviderConfig): SecretProviderConfig => {
    if (options.authorizer?.can(principal, "manageInstance", "InstanceSettings")) return provider;
    const { endpoint: _endpoint, ...rest } = provider;
    return rest;
  };
  // Read on use: a control plane built for its routes alone (unit tests) has no repositories.
  const providers = () => dependencies.repositories.secretProviders;
  let registry = registryOverride;
  const registryOf = () => (registry ??= createSecretProviderRegistry({ repositories: dependencies.repositories }));

  /** The provider of the principal's organization; another organization's is not found. */
  async function owned(principal: Principal, providerId: string): Promise<SecretProviderConfig> {
    const provider = await providers().findById(providerId);
    if (!provider || provider.orgId !== orgOf(principal))
      throw new AcornError("NOT_FOUND", `Secret provider ${providerId} not found`);
    return provider;
  }

  return {
    async list(principal) {
      return { items: (await providers().list(orgOf(principal))).map(provider => shown(principal, provider)) };
    },
    get: async (principal, providerId) => shown(principal, await owned(principal, providerId)),
    async create(principal, input) {
      const issues = validateSecretProviderSettings(input.kind, input.settings);
      if (issues.length > 0) invalid(issues);
      return providers().create(orgOf(principal), { ...input, endpoint: endpointOf(input.settings) });
    },
    async update(principal, providerId, input) {
      const provider = await owned(principal, providerId);
      if (input.settings) {
        const issues = validateSecretProviderSettings(provider.kind, input.settings);
        if (issues.length > 0) invalid(issues);
      }
      return providers().update(providerId, {
        ...input,
        ...(input.settings ? { endpoint: endpointOf(input.settings) } : {}),
      });
    },
    async remove(principal, providerId) {
      await owned(principal, providerId);
      // Variables that reference it fail their next deployment with SECRET_PROVIDER_UNAVAILABLE;
      // running deployments keep their frozen values.
      await providers().remove(providerId);
      return { status: "accepted" };
    },
    async test(principal, providerId) {
      const provider = await registryOf().providerFor(await owned(principal, providerId));
      const result = await provider.test();
      return result.ok ? { ok: true, issues: [] } : { ok: false, issues: result.error };
    },
    async bindings(principal, providerId) {
      await owned(principal, providerId);
      return { items: await providers().listBindings(providerId) };
    },
    async bind(principal, providerId, input) {
      const provider = await owned(principal, providerId);
      if (input.scope.kind !== provider.kind)
        invalid([{ path: "/scope/kind", message: `The scope of a ${provider.kind} provider` }]);
      const project = await dependencies.repositories.projects.findById(input.projectId);
      // A provider is bound to the projects of its own organization only (security review L8).
      if (!project || (project.orgId ?? DEFAULT_ORGANIZATION_ID) !== provider.orgId)
        throw new AcornError("PROJECT_NOT_FOUND", `Project ${input.projectId} not found`);
      if (input.environmentId !== undefined) {
        const environment = await dependencies.repositories.environments.findById(input.environmentId);
        if (environment?.projectId !== input.projectId)
          throw new AcornError("ENVIRONMENT_NOT_FOUND", `Environment ${input.environmentId} not found in the project`);
      }
      return providers().bind(providerId, input);
    },
    async unbind(principal, providerId, bindingId) {
      await owned(principal, providerId);
      const bindings = await providers().listBindings(providerId);
      if (!bindings.some(binding => binding.id === bindingId))
        throw new AcornError("NOT_FOUND", `Binding ${bindingId} not found`);
      await providers().unbind(bindingId);
      return { status: "accepted" };
    },
    async deploymentSecrets(deploymentId) {
      if (!(await dependencies.store.get(deploymentId)))
        throw new AcornError("DEPLOYMENT_NOT_FOUND", `Deployment ${deploymentId} not found`);
      return { items: await dependencies.repositories.deploymentSecrets.versions(deploymentId) };
    },
  };
}
