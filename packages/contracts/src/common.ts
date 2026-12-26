import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import "./formats";

// Primitives shared by every contract (spec 3.2).

/** Application-generated UUID (v7 recommended for time ordering). */
export const IdSchema = Type.String({ format: "uuid" });
/** DNS label of 1 to 32 characters (I1). */
export const SlugSchema = Type.String({ pattern: "^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$" });
/** Lowercase FQDN without trailing dot (I7). */
export const HostnameSchema = Type.String({ format: "hostname", maxLength: 253 });
/** "10s", "500ms", "5m", "1h". See parseDuration. */
export const DurationSchema = Type.String({ format: "duration" });
/** Environment variable name (I14). The ACORN_ prefix is reserved, see isReservedEnvKey. */
export const EnvKeySchema = Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" });
/** Docker image reference, checked more finely by the image builder. */
export const ImageRefSchema = Type.String({ minLength: 1, maxLength: 512 });

export type Id = Static<typeof IdSchema>;
export type Slug = Static<typeof SlugSchema>;
export type Hostname = Static<typeof HostnameSchema>;
export type Duration = Static<typeof DurationSchema>;
export type EnvKey = Static<typeof EnvKeySchema>;
export type ImageRef = Static<typeof ImageRefSchema>;

export const RESERVED_ENV_PREFIX = "ACORN_";
export function isReservedEnvKey(key: string): boolean {
  return key.startsWith(RESERVED_ENV_PREFIX);
}

const DURATION_UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const;
/** Converts a Duration to milliseconds. Throws on an invalid value. */
export function parseDuration(value: string): number {
  const match = /^([0-9]+)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  return Number(match[1]) * DURATION_UNITS[match[2] as keyof typeof DURATION_UNITS];
}

// ISO 8601 string on the wire, Date in code: Elysia encodes it in responses and the API client hands it
// back as a Date. Only API bodies use it; JSONB contracts carry plain strings (spec 3.0).
export const DateTimeSchema = Type.Codec(Type.String({ format: "date-time" }))
  .Decode(value => new Date(value))
  .Encode((value: Date) => value.toISOString());
/** ISO 8601 timestamp kept as a string, for documents stored as JSONB. */
export const TimestampStringSchema = Type.String({ format: "date-time" });

/** Reference to a secret held by a secret provider (M5). Never the secret value itself. */
export const SecretRefSchema = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    key: Type.String({ minLength: 1, maxLength: 512 }),
    version: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false }
);
export type SecretRef = Static<typeof SecretRefSchema>;

/** Git repository a resource or project builds from. `https` URLs, `file` only under a test flag. */
export const GitSourceSchema = Type.Object(
  {
    url: Type.String({ pattern: "^(https|file)://", maxLength: 2048 }),
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    /** Monorepo subdirectory holding paas.yaml and the build context. */
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    credentialRef: Type.Optional(SecretRefSchema),
    /**
     * Repository link of the resource (M3): the pipeline clones with a short-lived credential of
     * GitProvider.cloneCredential instead of `credentialRef`. Never stored with the credential.
     */
    repositoryLinkId: Type.Optional(IdSchema),
  },
  { additionalProperties: false }
);
export type GitSource = Static<typeof GitSourceSchema>;

export const RESOURCE_TYPES = ["application", "database", "cache", "worker", "cron", "container"] as const;
export const ResourceTypeSchema = Type.Enum(RESOURCE_TYPES);
export type ResourceType = Static<typeof ResourceTypeSchema>;
/** Resource types the M1 pipeline executes; the others fail with UNSUPPORTED_RESOURCE_TYPE (Q6). */
export const RESOURCE_TYPES_EXECUTABLE_M1 = ["application", "container"] as const satisfies readonly ResourceType[];
/** Resource types the pipeline executes from M5 on: `database` joins for its `postgres` engine (M5-J). */
export const RESOURCE_TYPES_EXECUTABLE = [
  ...RESOURCE_TYPES_EXECUTABLE_M1,
  "database",
] as const satisfies readonly ResourceType[];
/** Database engines the pipeline deploys (M5-J); the others stay UNSUPPORTED_RESOURCE_TYPE. */
export const DATABASE_ENGINES_EXECUTABLE = ["postgres"] as const;

export const NetworkScopeSchema = Type.Enum(["environment", "project"]);
export type NetworkScope = Static<typeof NetworkScopeSchema>;

export const DeploymentStrategySchema = Type.Enum(["recreate", "start-first"]);
export type DeploymentStrategy = Static<typeof DeploymentStrategySchema>;

export const RestartPolicySchema = Type.Enum(["no", "always", "unless-stopped", "on-failure"]);
export type RestartPolicy = Static<typeof RestartPolicySchema>;

// Validation results (spec 3.0).

export const IssueSchema = Type.Object(
  {
    /** JSON pointer to the offending value ("" for the root). */
    path: Type.String(),
    code: Type.String(),
    message: Type.String(),
    /** Warnings never make a value invalid. Absent means "error". */
    severity: Type.Optional(Type.Enum(["error", "warning"])),
    /** 1-based source line, when the input was YAML and the parser reported it. */
    line: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false }
);
export type Issue = Static<typeof IssueSchema>;

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export function issue(path: string, code: string, message: string): Issue {
  return { path, code, message };
}

/** True when the list holds at least one error (warnings do not count). */
export function hasErrors(issues: readonly Issue[]): boolean {
  return issues.some(entry => entry.severity !== "warning");
}

/**
 * Validates an external input (YAML, JSONB read back, HTTP body outside Elysia): applies schema
 * defaults on a copy, checks the schema, then the cross-field rules. No implicit type conversion
 * (no Value.Convert): a wrong type is an error, never a silent coercion. Warnings from `validate`
 * do not fail the parse.
 */
export function parseWith<T extends TSchema>(
  schema: T,
  validate: ((value: Static<T>) => Issue[]) | undefined,
  input: unknown
): Result<Static<T>, Issue[]> {
  const value = applyDefaults(schema, Value.Clone(input));
  if (!Value.Check(schema, value)) return err(schemaIssues(schema, value));
  const issues = validate?.(value as Static<T>) ?? [];
  return hasErrors(issues) ? err(issues) : ok(value as Static<T>);
}

type JsonSchema = {
  default?: unknown;
  properties?: Record<string, JsonSchema>;
  patternProperties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Fills schema defaults in place, like Value.Default. TypeBox 1.4 skips the values of a Record
 * unless the value schema has its own default, and throws on a Record with additionalProperties
 * false, so the contracts walk the schema themselves. For a union, the first member that validates
 * once defaulted wins.
 */
export function applyDefaults(schema: TSchema, value: unknown): unknown {
  const node = schema as JsonSchema;
  if (value === undefined) return node.default === undefined ? undefined : Value.Clone(node.default);
  if (node.anyOf) {
    for (const member of node.anyOf) {
      const candidate = applyDefaults(member as TSchema, Value.Clone(value));
      if (Value.Check(member as TSchema, candidate)) return candidate;
    }
    return value;
  }
  if (Array.isArray(value) && node.items) return value.map(item => applyDefaults(node.items as TSchema, item));
  if (!isRecord(value)) return value;
  for (const [key, property] of Object.entries(node.properties ?? {})) {
    const next = applyDefaults(property as TSchema, value[key]);
    if (next !== undefined) value[key] = next;
  }
  for (const [pattern, property] of Object.entries(node.patternProperties ?? {})) {
    const matcher = new RegExp(pattern);
    for (const key of Object.keys(value))
      if (matcher.test(key) && !(key in (node.properties ?? {})))
        value[key] = applyDefaults(property as TSchema, value[key]);
  }
  return value;
}

/** Schema errors as Issues, deduplicated by path, most specific first. */
export function schemaIssues(schema: TSchema, value: unknown): Issue[] {
  const seen = new Set<string>();
  const issues: Issue[] = [];
  for (const error of Value.Errors(schema, value)) {
    const key = `${error.instancePath}\u0000${error.keyword}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const extra =
      error.keyword === "additionalProperties" && "additionalProperties" in error.params
        ? `: ${(error.params.additionalProperties as string[]).join(", ")}`
        : "";
    issues.push(issue(error.instancePath, "VALIDATION_ERROR", `${error.message}${extra}`));
  }
  return issues;
}

/** Escapes one JSON pointer segment (RFC 6901). */
export function pointerSegment(segment: string | number): string {
  return String(segment).replaceAll("~", "~0").replaceAll("/", "~1");
}
export function pointer(...segments: (string | number)[]): string {
  return segments.map(segment => `/${pointerSegment(segment)}`).join("");
}

// RFC 9457 problem document. `code` is the stable token clients dispatch on, `type` its slug and
// `title` its summary; `detail` only describes this occurrence. Extension members are allowed.
export const ApiProblemSchema = Type.Object({
  type: Type.String(),
  code: Type.String(),
  title: Type.String(),
  status: Type.Integer(),
  detail: Type.Optional(Type.String()),
  instance: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
  issues: Type.Optional(Type.Array(IssueSchema)),
});
export type ApiProblem = Static<typeof ApiProblemSchema>;
