import {
  BUILTIN_SECRET_PROVIDER,
  DATABASE_URL_VARIABLE,
  isExecutableDatabase,
  isExposable,
  isReservedEnvKey,
  issue,
  pointer,
  type EnvEntry,
  type FieldSource,
  type Issue,
  type ResolveInput,
  type ResolvedBinding,
  type ResourceSpec,
  type SecretRef,
} from "@neotamia/ntacorn-contracts";
import { compareStrings, forEachLeaf } from "./tree";

// Linked resources (NTA-83): a binding gives the deployment the address of another resource of the
// same environment as `<PREFIX>_HOST` and `<PREFIX>_PORT`. The prefix is the binding alias, else the
// target slug, upper-cased with `-` as `_`. A postgres database also gives its connection URL
// (M5-J), a secret: `<PREFIX>_URL`, and `DATABASE_URL` when it is the only database bound and the
// resource does not define it.

/** Port the engines of database and cache resources listen on. */
const ENGINE_PORTS: Readonly<Record<string, number>> = {
  postgres: 5432,
  mysql: 3306,
  mariadb: 3306,
  mongodb: 27017,
  redis: 6379,
  valkey: 6379,
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const bindingPrefix = (alias: string): string => alias.toUpperCase().replaceAll("-", "_");

/** The exposed port, else the first declared port, else the engine default. */
export function bindingPort(spec: ResourceSpec): number | undefined {
  if (isExposable(spec) && spec.exposure) return spec.exposure.http.port;
  if ("ports" in spec && spec.ports?.[0]) return spec.ports[0].containerPort;
  return "engine" in spec ? ENGINE_PORTS[spec.engine] : undefined;
}

/**
 * The builtin reference of a database's connection URL: its own secret resource variable
 * DATABASE_URL_VARIABLE, in the key form of the resolve step (`resource/<id>/<KEY>`).
 */
export const databaseUrlSecretRef = (resourceId: string): SecretRef => ({
  provider: BUILTIN_SECRET_PROVIDER,
  key: `resource/${resourceId}/${DATABASE_URL_VARIABLE}`,
});

/** Every variable name a binding injects, clear values and secrets. */
const bindingNames = (binding: ResolvedBinding): string[] => [
  ...bindingVariables(binding).map(entry => entry.name),
  ...(binding.secrets ?? []).map(entry => entry.name),
];

/** Variables a binding injects, `_HOST` first. */
export function bindingVariables(binding: ResolvedBinding): EnvEntry[] {
  const entries: EnvEntry[] = [{ name: `${binding.prefix}_HOST`, value: binding.host }];
  if (binding.port !== undefined) entries.push({ name: `${binding.prefix}_PORT`, value: String(binding.port) });
  return entries;
}

/**
 * Resolves the bindings of `spec` against the linked resources of the context. Refuses a missing
 * target, a target outside the environment, the resource itself, and a variable name that is
 * invalid, reserved (ACORN_*), defined by the user or injected by another binding.
 */
export function resolveBindings(
  input: ResolveInput,
  spec: ResourceSpec,
  sources: Record<string, FieldSource>
): { bindings: ResolvedBinding[] | undefined; issues: Issue[] } {
  const declared = "bindings" in spec ? (spec.bindings ?? []) : [];
  if (declared.length === 0) return { bindings: undefined, issues: [] };
  const issues: Issue[] = [];
  const linked = new Map((input.linkedResources ?? []).map(resource => [resource.id, resource]));
  const userNames = new Set(input.variables.map(variable => variable.key));
  const taken = new Map<string, number>();
  const bindings: ResolvedBinding[] = [];

  declared.forEach((binding, index) => {
    const at = (field: string) => pointer("resource", "bindings", index, field);
    const target = linked.get(binding.resourceId);
    if (binding.resourceId === input.resource.id) {
      issues.push(issue(at("resourceId"), "VALIDATION_ERROR", "A resource cannot be bound to itself"));
      return;
    }
    if (!target) {
      issues.push(issue(at("resourceId"), "VALIDATION_ERROR", `Bound resource ${binding.resourceId} does not exist`));
      return;
    }
    if (target.environmentId !== input.environment.id) {
      issues.push(
        issue(
          at("resourceId"),
          "VALIDATION_ERROR",
          `Bound resource "${target.slug}" is not in the environment "${input.environment.slug}"`
        )
      );
      return;
    }
    const resolved: ResolvedBinding = {
      resourceId: target.id,
      prefix: bindingPrefix(binding.alias ?? target.slug),
      host: `${target.slug}.${input.environment.slug}`,
    };
    const port = bindingPort(target.spec);
    if (port !== undefined) resolved.port = port;
    if (isExecutableDatabase(target.spec))
      resolved.secrets = [{ name: `${resolved.prefix}_URL`, secretRef: databaseUrlSecretRef(target.id) }];
    const field = binding.alias === undefined ? "resourceId" : "alias";
    if (!ENV_KEY.test(resolved.prefix)) {
      issues.push(issue(at(field), "VALIDATION_ERROR", `"${resolved.prefix}" is not a valid variable prefix`));
      return;
    }
    let conflict = false;
    for (const name of bindingNames(resolved)) {
      const message = isReservedEnvKey(name)
        ? `${name} uses the reserved ACORN_ prefix`
        : userNames.has(name)
          ? `${name} is already defined as a variable`
          : taken.has(name)
            ? `${name} is already injected by binding ${taken.get(name)}`
            : undefined;
      if (message) {
        issues.push(issue(at(field), "CONFIG_CONFLICT", `${message}: set another alias on this binding`));
        conflict = true;
      }
      taken.set(name, index);
    }
    if (!conflict) bindings.push(resolved);
  });

  // DATABASE_URL, the name most frameworks read, for the only database bound (M5-J).
  const databases = bindings.filter(binding => binding.secrets !== undefined);
  const database = databases[0];
  if (databases.length === 1 && database && !userNames.has(DATABASE_URL_VARIABLE) && !taken.has(DATABASE_URL_VARIABLE))
    database.secrets = [
      ...(database.secrets ?? []),
      { name: DATABASE_URL_VARIABLE, secretRef: databaseUrlSecretRef(database.resourceId) },
    ];
  const sorted = bindings.toSorted((a, b) => compareStrings(a.prefix, b.prefix));
  // Bindings are only set through the API (paas.yaml has none).
  sorted.forEach((binding, index) =>
    forEachLeaf(binding, pointer("bindings", index), leaf => (sources[leaf] = { kind: "ui" }))
  );
  return { bindings: sorted, issues };
}
