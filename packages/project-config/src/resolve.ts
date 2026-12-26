import {
  AcornError,
  DEFAULT_TLS_STRATEGY,
  DomainAttachmentSchema,
  ERROR_CODES,
  EffectiveConfigSchema,
  LABEL_PREFIX,
  applyDefaults,
  isExposed,
  isReservedEnvKey,
  issue,
  parseWith,
  pointer,
  selectPaasService,
  validateEdgeRoute,
  type DomainAttachment,
  type EffectiveConfig,
  type EnvEntry,
  type ErrorCode,
  type FieldSource,
  type InheritanceLevel,
  type Issue,
  type ResolveInput,
  type ResolveResult,
  type ResourceLimitsSpec,
  type TlsDefaults,
} from "@neotamia/ntacorn-contracts";
import { resolveBindings } from "./bindings";
import { mergeConfig } from "./merge";
import { clone, compareStrings, forEachLeaf, sortKeys, valueAt } from "./tree";

/** Name of the platform variable holding the URL of a preview (NTA-15, NTA-25). */
export const PREVIEW_URL_VARIABLE = "PREVIEW_URL";
/** Provider of the SecretRef given to secret variables: the instance's own variable store (Q8). */
export const VARIABLE_SECRET_PROVIDER = "acorn";

/** Edge labels belong to exposure.http.customLabels: a plain label must never route traffic (I10). */
export function isEdgeLabel(key: string): boolean {
  return /^caddy(?:$|[._])/.test(key);
}
export function isReservedLabel(key: string): boolean {
  return key.startsWith(`${LABEL_PREFIX}.`);
}

function warning(path: string, code: string, message: string): Issue {
  return { ...issue(path, code, message), severity: "warning" };
}

function fail(issues: Issue[], prefix: string): never {
  const first = issues.find(entry => entry.severity !== "warning") ?? issues[0];
  const code = (ERROR_CODES as readonly string[]).includes(first?.code ?? "")
    ? (first?.code as ErrorCode)
    : "VALIDATION_ERROR";
  const path = `${prefix}${first?.path ?? ""}`;
  throw new AcornError(code, `Invalid configuration at ${path}: ${first?.message ?? "unknown error"}`, { path });
}

interface Level<T> {
  value: T | undefined;
  source: FieldSource;
}

/** The first level that defines the value, from the most specific; undefined when none does. */
function firstLevel<T>(levels: Level<T>[]): Level<T> | undefined {
  return levels.find(level => level.value !== undefined);
}

const inherited = (level: InheritanceLevel): FieldSource => ({ kind: "inherited", level });

/**
 * Merge plus inheritance into the effective configuration (spec 2.4). From the most specific level
 * to the most general: resource, environment, project, instance for the strategy and the limits
 * (each limit field on its own); environment, project, instance for TLS (each field on its own, the
 * domain's own `tls` first); project then instance for the network scope (NTA-80). Variables of the
 * resource override those of its environment. Bindings resolve against the linked resources of the
 * context (NTA-83). Throws an AcornError when the result is invalid.
 */
export function resolveInheritance(input: ResolveInput): ResolveResult {
  const { instance, project, environment, resource } = input;
  const warnings: Issue[] = [];
  if (input.paas) {
    const linked = [resource.slug];
    warnings.push(...selectPaasService(input.paas, resource.slug, linked).warnings);
  }
  const merged = mergeConfig({ file: input.paas, ui: resource.spec, resourceSlug: resource.slug });
  warnings.push(...merged.warnings);
  const spec = merged.config;
  const sources: Record<string, FieldSource> = { ...merged.sources };

  // Network scope: project then instance only.
  const scope = firstLevel([
    { value: project.defaults.network?.scope, source: inherited("project") },
    { value: instance.defaults.network.scope, source: inherited("instance") },
  ]) as Level<EffectiveConfig["networkScope"]>;
  sources["/networkScope"] = scope.source;

  // Strategy: resource, environment, project, instance.
  const resourceStrategy = "strategy" in spec ? spec.strategy : undefined;
  const strategy = firstLevel([
    { value: resourceStrategy, source: sources["/resource/strategy"] ?? { kind: "ui" } },
    { value: environment.defaults.strategy, source: inherited("environment") },
    { value: project.defaults.strategy, source: inherited("project") },
    { value: instance.defaults.strategy, source: inherited("instance") },
  ]) as Level<EffectiveConfig["strategy"]>;
  sources["/strategy"] = strategy.source;

  // Limits: every field resolves on its own.
  const limits: ResourceLimitsSpec = {};
  for (const field of ["cpus", "memoryMb"] as const) {
    const found = firstLevel<number>([
      { value: spec.limits?.[field], source: sources[`/resource/limits/${field}`] ?? { kind: "ui" } },
      { value: environment.defaults.limits?.[field], source: inherited("environment") },
      { value: project.defaults.limits?.[field], source: inherited("project") },
      { value: instance.defaults.limits?.[field], source: inherited("instance") },
    ]);
    if (!found) continue;
    limits[field] = found.value;
    sources[`/limits/${field}`] = found.source;
  }

  // TLS defaults: environment, project, instance, every field on its own.
  const tlsLevels: [TlsDefaults | undefined, FieldSource][] = [
    [environment.defaults.tls, inherited("environment")],
    [project.defaults.tls, inherited("project")],
    [instance.defaults.tls, inherited("instance")],
  ];
  const tlsField = <K extends keyof TlsDefaults>(key: K) =>
    firstLevel(tlsLevels.map(([defaults, source]) => ({ value: defaults?.[key], source })));
  const tlsStrategy = tlsField("strategy");
  const tls: TlsDefaults = { strategy: tlsStrategy?.value ?? DEFAULT_TLS_STRATEGY };
  sources["/tls/strategy"] = tlsStrategy?.source ?? { kind: "default" };
  for (const key of ["dnsProvider", "wildcardZone"] as const) {
    const found = tlsField(key);
    if (!found) continue;
    Object.assign(tls, { [key]: found.value });
    sources[`/tls/${key}`] = found.source;
  }

  // Domains: only an exposed resource has some (I10). Sorted by host, so that the order the
  // database returns them in never changes the spec.
  let domains: DomainAttachment[] = [];
  if (isExposed(spec)) {
    domains = input.domains
      .map(domain => applyDefaults(DomainAttachmentSchema, clone(domain)) as DomainAttachment)
      .toSorted((a, b) => compareStrings(a.host, b.host))
      .map(domain => ({ ...domain, tls: domain.tls ?? tls.strategy }));
    const raw = new Map(input.domains.map(domain => [domain.host, domain]));
    domains.forEach((domain, index) => {
      const original = raw.get(domain.host);
      forEachLeaf(domain, pointer("domains", index), (leaf, relative) => {
        if (relative === "/tls" && original?.tls === undefined) sources[leaf] = sources["/tls/strategy"] as FieldSource;
        else sources[leaf] = valueAt(original, relative) === undefined ? { kind: "default" } : { kind: "ui" };
      });
    });
    if (domains.length > 0 && "exposure" in spec && spec.exposure) {
      const route = { domains, servicePort: spec.exposure.http.port, tlsDefault: tls.strategy };
      const issues = validateEdgeRoute(route, {
        environment: environment.defaults.tls,
        project: project.defaults.tls,
        instance: instance.defaults.tls,
      });
      if (issues.length > 0) fail(issues, "");
    }
  } else if (input.domains.length > 0)
    warnings.push(warning("/domains", "VALIDATION_ERROR", "Domains are ignored: the resource is not exposed"));

  // Labels the derivation drops: they would bypass the edge or impersonate the platform.
  const labels = "labels" in spec ? (spec.labels ?? {}) : {};
  for (const key of Object.keys(labels).toSorted(compareStrings)) {
    if (isEdgeLabel(key))
      warnings.push(
        warning(
          pointer("resource", "labels", key),
          "EDGE_LABEL_CONFLICT",
          "Edge labels go in exposure.http.customLabels; this label is not applied"
        )
      );
    else if (isReservedLabel(key))
      warnings.push(
        warning(pointer("resource", "labels", key), "VALIDATION_ERROR", `Labels under ${LABEL_PREFIX} are reserved`)
      );
  }

  const { variables, secretMounts } = resolveVariables(input, warnings, sources);
  const bound = resolveBindings(input, spec, sources);
  if (bound.issues.length > 0) fail(bound.issues, "");

  const config: EffectiveConfig = {
    schemaVersion: 1,
    resource: spec,
    networkScope: scope.value as EffectiveConfig["networkScope"],
    strategy: strategy.value as EffectiveConfig["strategy"],
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    tls,
    domains,
    variables,
    ...(secretMounts.length > 0 ? { secretMounts } : {}),
    ...(bound.bindings ? { bindings: bound.bindings } : {}),
    sources: sortKeys(sources),
    conflicts: merged.conflicts,
  };
  const checked = parseWith(EffectiveConfigSchema, undefined, config);
  if (!checked.ok) fail(checked.error, "");
  return { config, warnings };
}

/**
 * Environment variables then resource variables (which win), sorted by name. Secrets become
 * references: the variable's own `secretRef` (M5, an external provider), else the builtin one.
 * Secrets with a `mountPath` are also listed in `secretMounts` (M5-A).
 */
function resolveVariables(
  input: ResolveInput,
  warnings: Issue[],
  sources: Record<string, FieldSource>
): { variables: EnvEntry[]; secretMounts: NonNullable<EffectiveConfig["secretMounts"]> } {
  const byName = new Map<string, { entry: EnvEntry; level: "environment" | "resource"; mountPath?: string }>();
  for (const level of ["environment", "resource"] as const) {
    const seen = new Set<string>();
    for (const variable of input.variables.filter(entry => entry.level === level)) {
      const path = pointer("variables", variable.key);
      if (seen.has(variable.key))
        throw new AcornError("VALIDATION_ERROR", `Variable ${variable.key} is defined twice at the ${level} level`, {
          path,
        });
      seen.add(variable.key);
      if (isReservedEnvKey(variable.key)) {
        warnings.push(warning(path, "VALIDATION_ERROR", "The ACORN_ prefix is reserved: this variable is not applied"));
        continue;
      }
      if (variable.key === PREVIEW_URL_VARIABLE && input.environment.kind === "preview")
        warnings.push(warning(path, "VALIDATION_ERROR", "PREVIEW_URL is set by the platform in a preview environment"));
      const owner = level === "resource" ? input.resource.id : input.environment.id;
      const secret = variable.isSecret || variable.secretRef !== undefined;
      const entry: EnvEntry = secret
        ? {
            name: variable.key,
            secretRef: variable.secretRef ?? {
              provider: VARIABLE_SECRET_PROVIDER,
              key: `${level}/${owner}/${variable.key}`,
            },
          }
        : { name: variable.key, value: variable.value };
      byName.set(variable.key, {
        entry,
        level,
        ...(secret && variable.mountPath !== undefined ? { mountPath: variable.mountPath } : {}),
      });
    }
  }
  const sorted = [...byName.values()].toSorted((a, b) => compareStrings(a.entry.name, b.entry.name));
  sorted.forEach(({ entry, level }, index) => {
    const source: FieldSource = level === "resource" ? { kind: "ui" } : inherited("environment");
    forEachLeaf(entry, pointer("variables", index), leaf => (sources[leaf] = source));
  });
  const secretMounts = sorted.flatMap(({ entry, mountPath }) =>
    mountPath === undefined ? [] : [{ name: entry.name, path: mountPath }]
  );
  return { variables: sorted.map(({ entry }) => entry), secretMounts };
}
