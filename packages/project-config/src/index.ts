// Public API of @neotamia/ntacorn-project-config (lot E): paas.yaml parsing, field precedence,
// merge with provenance, inheritance and DeploymentSpec derivation. Pure: no I/O.

// Input and output types live in the contracts (config.ts) so that core and the test fakes share them.
export type {
  ConfigVariable,
  DeploymentContext,
  DeriveInput,
  LinkedResource,
  MergeResult,
  ResolveInput,
  ResolveResult,
  ResolvedBinding,
} from "@neotamia/ntacorn-contracts";

export { PAAS_YAML_MAX_BYTES, parsePaasYaml } from "./parse";
export { configFieldMeta, precedenceOf } from "./meta";
export { mergeConfig, type MergeInput, type MergeOutput } from "./merge";
export { PREVIEW_URL_VARIABLE, VARIABLE_SECRET_PROVIDER, resolveInheritance } from "./resolve";
export { bindingPort, bindingPrefix, bindingVariables, databaseUrlSecretRef } from "./bindings";
export { APP_NETWORK_KEY, DEFAULT_RESTART, deriveDeploymentSpec } from "./derive";
export { canonicalJson, canonicalize, specHash } from "./hash";
