// Docker names and labels (spec 2.6). Pure helpers shared by the emitter, the runtime and the
// configuration engine. Names derive from ids, never from slugs alone (I12).

export const LABEL_PREFIX = "re.neotamia.acorn";
export const LABELS = {
  managed: `${LABEL_PREFIX}.managed`,
  instance: `${LABEL_PREFIX}.instance`,
  kind: `${LABEL_PREFIX}.kind`,
  project: `${LABEL_PREFIX}.project`,
  environment: `${LABEL_PREFIX}.environment`,
  resource: `${LABEL_PREFIX}.resource`,
  deployment: `${LABEL_PREFIX}.deployment`,
  revision: `${LABEL_PREFIX}.revision`,
  networkScope: `${LABEL_PREFIX}.network-scope`,
  volumeRetention: `${LABEL_PREFIX}.retention`,
  template: `${LABEL_PREFIX}.template`,
} as const;

export type ManagedObjectKind = "service" | "network" | "volume" | "edge";

export const PLATFORM_NETWORK = "acorn-platform";
export const DEFAULT_EDGE_CONTAINER = "acorn-caddy";
const MAX_DNS_LABEL = 63;

/** UUID without dashes, lowercase (32 characters). */
export function hex(id: string): string {
  return id.replaceAll("-", "").toLowerCase();
}

export const environmentNetworkName = (environmentId: string): string => `acorn-e-${hex(environmentId)}`;
export const projectNetworkName = (projectId: string): string => `acorn-p-${hex(projectId)}`;
export function networkName(
  scope: "environment" | "project",
  ids: { projectId: string; environmentId: string }
): string {
  return scope === "project" ? projectNetworkName(ids.projectId) : environmentNetworkName(ids.environmentId);
}
/** Compose project, one per resource. */
export const runtimeProjectName = (resourceId: string): string => `acorn-r-${hex(resourceId)}`;
export const volumeName = (resourceId: string, volume: string): string => `acorn-v-${hex(resourceId)}-${volume}`;
/** Local tag of an image built by the dockerfile builder (no registry push in M1). */
export const builtImageTag = (resourceId: string, deploymentId: string): string =>
  `acorn.local/${hex(resourceId)}:${hex(deploymentId)}`;

/** `<resource>.<environment>` always, plus `<resource>` in environment scope. */
export function networkAliases(
  resourceSlug: string,
  environmentSlug: string,
  scope: "environment" | "project"
): string[] {
  const qualified = `${resourceSlug}.${environmentSlug}`;
  return scope === "environment" ? [qualified, resourceSlug] : [qualified];
}

/** 32-bit FNV-1a, hex. Pure and stable: only disambiguates truncated labels. */
export function shortHash(value: string, length = 6): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").slice(0, length);
}

/**
 * Default platform hostname `<resource>-<environment>-<project>.<baseDomain>`, in a single label so
 * that a `*.<baseDomain>` wildcard certificate covers it. A label longer than 63 characters is
 * truncated and suffixed with a 6-character hash of the full label.
 */
export function platformHostname(input: {
  resource: string;
  environment: string;
  project: string;
  baseDomain: string;
}): string {
  let label = `${input.resource}-${input.environment}-${input.project}`;
  if (label.length > MAX_DNS_LABEL) {
    const suffix = shortHash(label);
    label = `${label.slice(0, MAX_DNS_LABEL - suffix.length - 1).replace(/-+$/, "")}-${suffix}`;
  }
  return `${label}.${input.baseDomain}`;
}

export interface AcornLabelInput {
  instanceId: string;
  kind: ManagedObjectKind;
  projectId?: string | undefined;
  environmentId?: string | undefined;
  resourceId?: string | undefined;
  deploymentId?: string | undefined;
  revision?: number | undefined;
  networkScope?: "environment" | "project" | undefined;
}

/** Labels every NTAcorn Docker object carries (I13), with sorted keys. */
export function acornLabels(input: AcornLabelInput): Record<string, string> {
  const entries: [string, string | undefined][] = [
    [LABELS.managed, "true"],
    [LABELS.instance, input.instanceId],
    [LABELS.kind, input.kind],
    [LABELS.project, input.projectId],
    [LABELS.environment, input.environmentId],
    [LABELS.resource, input.resourceId],
    [LABELS.deployment, input.deploymentId],
    [LABELS.revision, input.revision === undefined ? undefined : String(input.revision)],
    [LABELS.networkScope, input.networkScope],
  ];
  return Object.fromEntries(
    entries
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .toSorted(([a], [b]) => a.localeCompare(b))
  );
}

/** True when the object belongs to this instance; the runtime never touches anything else (I13). */
export function isManagedBy(labels: Record<string, string> | undefined, instanceId: string): boolean {
  return labels?.[LABELS.managed] === "true" && labels[LABELS.instance] === instanceId;
}
