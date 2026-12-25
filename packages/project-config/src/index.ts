// Public API of @neotamia/ntacorn-project-config (lot E): paas.yaml parsing, field precedence,
// merge with provenance, inheritance and DeploymentSpec derivation. Pure: no I/O.
import type {
  ConfigFieldMeta,
  DeploymentSpec,
  DeriveInput,
  Issue,
  MergeResult,
  PaasConfigV1,
  ResolveInput,
  ResolveResult,
  ResourceSpec,
  Result,
} from "@neotamia/ntacorn-contracts";

// Input and output types live in the contracts (config.ts) so that core and the test fakes share them.
export type {
  ConfigVariable,
  DeploymentContext,
  DeriveInput,
  MergeResult,
  ResolveInput,
  ResolveResult,
} from "@neotamia/ntacorn-contracts";

const notImplemented = (name: string): never => {
  throw new Error(`project-config: ${name} is not implemented yet (lot E)`);
};

/** Parses paas.yaml with Bun.YAML, then PaasConfigV1Schema and validatePaasConfig. Issues carry the line when known. */
export function parsePaasYaml(text: string): Result<PaasConfigV1, Issue[]> {
  void text;
  return notImplemented("parsePaasYaml");
}

/** Precedence of each EffectiveConfig field (NTA-8: build and services from the file, the rest from the UI). */
export const configFieldMeta: ConfigFieldMeta = {};

/** Merges paas.yaml and the API values field by field, recording sources and conflicts. */
export function mergeConfig(input: { file?: PaasConfigV1 | undefined; ui: ResourceSpec }): MergeResult {
  void input;
  return notImplemented("mergeConfig");
}

/** Merge plus inheritance (resource, environment, project, instance) into the effective configuration. */
export function resolveInheritance(input: ResolveInput): ResolveResult {
  void input;
  return notImplemented("resolveInheritance");
}

/** The only producer of DeploymentSpec (I16), deterministic with sorted keys (I17). Injects ACORN_* variables. */
export function deriveDeploymentSpec(input: DeriveInput): DeploymentSpec {
  void input;
  return notImplemented("deriveDeploymentSpec");
}

/** SHA-256 of the canonical JSON of the spec, hex. */
export function specHash(spec: DeploymentSpec): string {
  void spec;
  return notImplemented("specHash");
}
