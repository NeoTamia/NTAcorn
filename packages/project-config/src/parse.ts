import {
  HealthCheckSpecSchema,
  PaasBuildSchema,
  PaasConfigV1Schema,
  PaasServiceSchema,
  SlugSchema,
  err,
  issue,
  ok,
  parseWith,
  pointer,
  schemaIssues,
  validatePaasConfig,
  type Issue,
  type PaasConfigV1,
  type Result,
} from "@neotamia/ntacorn-contracts";
import { isRecord } from "./tree";
import { lineOf, locateYaml, syntaxErrorLine, type YamlLocations } from "./yaml-lines";

/** A paas.yaml holds a few lines; the cap bounds the work done on hostile input. */
export const PAAS_YAML_MAX_BYTES = 64 * 1024;

const CODE = "INVALID_PAAS_CONFIG";

type Schema = Parameters<typeof schemaIssues>[0];
interface UnionMember {
  properties?: { type?: { const?: unknown } };
}

/** Members of a union discriminated by a literal `type`, by discriminant. */
function membersByType(union: Schema): Map<string, Schema> {
  const members = (union as unknown as { anyOf: Schema[] }).anyOf;
  return new Map(
    members.map(member => [String((member as unknown as UnionMember).properties?.type?.const), member] as const)
  );
}
const BUILD_MEMBERS = membersByType(PaasBuildSchema);
const HEALTH_CHECK_MEMBERS = membersByType(HealthCheckSpecSchema);

const ADDITIONAL = "must not have additional properties";
const FALSE_SCHEMA = "schema is false";
const SLUG = new RegExp((SlugSchema as unknown as { pattern: string }).pattern);
/** Stands for a section validated on its own, so that its errors are not reported twice. */
const VALID_BUILD = { type: "image", image: "placeholder" };

function prefixed(issues: Issue[], path: string): Issue[] {
  return issues.map(entry => ({ ...entry, path: `${path}${entry.path}` }));
}

/**
 * Rewrites TypeBox errors for people: an unknown key is reported once, at its own path (TypeBox
 * reports it on the key and on its parent).
 */
function humanize(issues: Issue[]): Issue[] {
  return issues
    .filter(entry => !entry.message.startsWith(ADDITIONAL))
    .map(entry => {
      if (entry.message !== FALSE_SCHEMA) return { ...entry, code: CODE };
      const key = entry.path
        .slice(entry.path.lastIndexOf("/") + 1)
        .replaceAll("~1", "/")
        .replaceAll("~0", "~");
      return issue(entry.path, CODE, `Unknown key "${key}"`);
    });
}

/**
 * A union reports the errors of every member, so only the member the `type` discriminant names is
 * checked; an unknown discriminant gives a single issue.
 */
function unionIssues(value: unknown, path: string, members: Map<string, Schema>): Issue[] {
  const expected = [...members.keys()].join(", ");
  if (!isRecord(value)) return [issue(path, CODE, "must be an object")];
  const member = typeof value.type === "string" ? members.get(value.type) : undefined;
  if (!member)
    return [
      issue(
        `${path}/type`,
        CODE,
        value.type === undefined ? `type is required (${expected})` : `type must be one of ${expected}`
      ),
    ];
  return humanize(prefixed(schemaIssues(member, value), path));
}

/**
 * TypeBox stops at the first union that fails, which would hide the errors of later sections: the
 * top level, `build` and every service are checked on their own.
 */
function describeSchemaIssues(input: unknown, fallback: Issue[]): Issue[] {
  if (!isRecord(input)) return humanize(fallback);
  const top: Record<string, unknown> = { ...input };
  if (top.build !== undefined) top.build = VALID_BUILD;
  if (isRecord(top.services)) top.services = {};
  const issues = humanize(schemaIssues(PaasConfigV1Schema, top));
  if (input.build !== undefined) issues.push(...unionIssues(input.build, "/build", BUILD_MEMBERS));
  if (isRecord(input.services))
    for (const [name, service] of Object.entries(input.services)) {
      const path = pointer("services", name);
      if (!SLUG.test(name))
        issues.push(
          issue(path, CODE, `Service "${name}" must be named after a resource slug (lowercase, digits, dashes)`)
        );
      if (!isRecord(service)) {
        issues.push(issue(path, CODE, "must be an object"));
        continue;
      }
      const { healthCheck, ...rest } = service;
      issues.push(...humanize(prefixed(schemaIssues(PaasServiceSchema, rest), path)));
      if (healthCheck !== undefined)
        issues.push(...unionIssues(healthCheck, `${path}/healthCheck`, HEALTH_CHECK_MEMBERS));
    }
  return issues.length > 0 ? issues : humanize(fallback);
}

function protoKeys(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => protoKeys(item, `${path}/${index}`));
  if (!isRecord(value)) return [];
  return Object.keys(value).flatMap(key =>
    key === "__proto__" ? [`${path}/__proto__`] : protoKeys(value[key], `${path}${pointer(key)}`)
  );
}

function withLines(issues: Issue[], locations: YamlLocations): Issue[] {
  const seen = new Set<string>();
  return issues
    .filter(entry => {
      const key = `${entry.path}\u0000${entry.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(entry => {
      const line = entry.line ?? lineOf(locations, entry.path);
      return line === undefined ? entry : { ...entry, line };
    })
    .toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

/**
 * Parses paas.yaml with Bun.YAML, then PaasConfigV1Schema and validatePaasConfig. Every issue has
 * the code INVALID_PAAS_CONFIG (UNSUPPORTED_BUILD_TYPE for a compose build, refused in M1), a JSON
 * pointer and, when it can be located, the 1-based line.
 */
export function parsePaasYaml(text: string): Result<PaasConfigV1, Issue[]> {
  if (new TextEncoder().encode(text).length > PAAS_YAML_MAX_BYTES)
    return err([issue("", CODE, `paas.yaml must not exceed ${PAAS_YAML_MAX_BYTES / 1024} KiB`)]);

  let input: unknown;
  try {
    input = Bun.YAML.parse(text);
  } catch (error) {
    // Bun's message names the problem without quoting the document, so it is safe to show.
    const reason = error instanceof Error ? error.message.replace(/^YAML Parse error:\s*/, "") : "syntax error";
    const found = issue("", CODE, `Invalid YAML: ${reason}`);
    const line = syntaxErrorLine(text);
    return err([line === undefined ? found : { ...found, line }]);
  }

  if (input === null || input === undefined) return err([issue("", CODE, "paas.yaml is empty")]);
  if (Array.isArray(input) && /^---/m.test(text))
    return err([issue("", CODE, "paas.yaml must hold a single YAML document")]);

  const locations = locateYaml(text);
  const duplicates = locations.duplicates.map(entry => ({
    ...issue(entry.path, CODE, "Duplicate key: YAML would silently keep the last value"),
    line: entry.line,
  }));

  // TypeBox copies values by assignment, which turns a "__proto__" key into a prototype that the
  // schema never sees: such keys are refused before.
  const prototypes = protoKeys(input).map(path => issue(path, CODE, 'Unknown key "__proto__"'));
  if (prototypes.length > 0) return err(withLines([...duplicates, ...prototypes], locations));

  const parsed = parseWith(PaasConfigV1Schema, validatePaasConfig, input);
  if (!parsed.ok) {
    const described = parsed.error.some(entry => entry.code === "VALIDATION_ERROR")
      ? describeSchemaIssues(input, parsed.error)
      : parsed.error;
    return err(withLines([...duplicates, ...described], locations));
  }
  if (duplicates.length > 0) return err(withLines(duplicates, locations));
  if (parsed.value.build.type === "compose")
    return err(
      withLines(
        [issue("/build/type", "UNSUPPORTED_BUILD_TYPE", "Compose builds are not supported yet (M1)")],
        locations
      )
    );
  return ok(parsed.value);
}
