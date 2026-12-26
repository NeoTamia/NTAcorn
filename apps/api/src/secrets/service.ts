import {
  AcornError,
  type CreateSecretProvider,
  type CreateSecretProviderBinding,
  type DeploymentSecretVersionList,
  type Principal,
  type SecretProviderBinding,
  type SecretProviderBindingList,
  type SecretProviderConfig,
  type SecretProviderList,
  type SecretProviderTestResult,
  type UpdateSecretProvider,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

// Secret providers of the organization and the frozen secrets of a deployment (lot AA, spec M5
// 3.2). Every method answers 501 until AA implements it on `repositories.secretProviders` and
// `repositories.deploymentSecrets`; settings never leave the service in clear.

const later = (what: string): never => {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AA)`);
};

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

export function createSecretService(_dependencies: ControlPlaneDependencies): SecretService {
  return {
    list: async () => later("Listing secret providers"),
    get: async () => later("Reading a secret provider"),
    create: async () => later("Creating a secret provider"),
    update: async () => later("Updating a secret provider"),
    remove: async () => later("Removing a secret provider"),
    test: async () => later("Testing a secret provider"),
    bindings: async () => later("Listing the bindings of a secret provider"),
    bind: async () => later("Binding a secret provider"),
    unbind: async () => later("Unbinding a secret provider"),
    deploymentSecrets: async () => later("Reading the secrets of a deployment"),
  };
}
