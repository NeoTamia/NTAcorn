import { Type, type Static } from "typebox";
import { EnvKeySchema, ImageRefSchema, SlugSchema, issue, pointer, type Issue } from "./common";
import { HealthCheckSpecSchema } from "./deployment-spec";

// paas.yaml v1 (NTA-11). Scope v1 (NTA-64, NTA-8): `build` and `services` only; everything else is
// configured through the API. Parsing (Bun.YAML) lives in project-config.

export const PaasBuildSchema = Type.Union([
  Type.Object(
    {
      type: Type.Literal("dockerfile"),
      /** Default "Dockerfile", relative to the repository (or GitSource.path). */
      dockerfile: Type.Optional(Type.String({ minLength: 1 })),
      /** Default ".". */
      context: Type.Optional(Type.String({ minLength: 1 })),
      target: Type.Optional(Type.String({ minLength: 1 })),
      args: Type.Optional(Type.Record(EnvKeySchema, Type.String(), { additionalProperties: false })),
    },
    { additionalProperties: false }
  ),
  Type.Object({ type: Type.Literal("image"), image: ImageRefSchema }, { additionalProperties: false }),
  /** Accepted by the schema, refused by the M1 pipeline with UNSUPPORTED_BUILD_TYPE (Q7). */
  Type.Object(
    { type: Type.Literal("compose"), composeFile: Type.String({ minLength: 1 }) },
    { additionalProperties: false }
  ),
]);
export type PaasBuild = Static<typeof PaasBuildSchema>;

/** HealthCheckSpec with optional timing (the defaults fill the rest). */
export const PaasHealthCheckSchema = HealthCheckSpecSchema;
export type PaasHealthCheck = Static<typeof PaasHealthCheckSchema>;

export const PaasServiceSchema = Type.Object(
  {
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    healthCheck: Type.Optional(PaasHealthCheckSchema),
  },
  { additionalProperties: false }
);
export type PaasService = Static<typeof PaasServiceSchema>;

export const PaasConfigV1Schema = Type.Object(
  {
    version: Type.Literal(1),
    build: PaasBuildSchema,
    services: Type.Optional(Type.Record(SlugSchema, PaasServiceSchema, { additionalProperties: false })),
  },
  { additionalProperties: false }
);
export type PaasConfigV1 = Static<typeof PaasConfigV1Schema>;

/**
 * Normalizes a repository-relative path. Returns null for an absolute path, a backslash, a NUL byte
 * or a `..` that leaves the repository. "." is the repository root.
 */
export function normalizeRepoPath(path: string): string | null {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0") || /^[a-z]:/i.test(path))
    return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length === 0 ? "." : parts.join("/");
}

/** Cross-field rules of paas.yaml: build paths stay inside the repository. */
export function validatePaasConfig(config: PaasConfigV1): Issue[] {
  const issues: Issue[] = [];
  if (config.build.type === "dockerfile") {
    for (const key of ["dockerfile", "context"] as const) {
      const value = config.build[key];
      if (value !== undefined && normalizeRepoPath(value) === null)
        issues.push(issue(pointer("build", key), "INVALID_PAAS_CONFIG", "Path must stay inside the repository"));
    }
  }
  if (config.build.type === "compose" && normalizeRepoPath(config.build.composeFile) === null)
    issues.push(issue(pointer("build", "composeFile"), "INVALID_PAAS_CONFIG", "Path must stay inside the repository"));
  return issues;
}

/**
 * Picks the `services` entry of a resource: its slug, or the only entry. Keys that match none of the
 * resources linked to the repository come back as warnings (Q7).
 */
export function selectPaasService(
  config: PaasConfigV1,
  resourceSlug: string,
  linkedResourceSlugs: readonly string[] = [resourceSlug]
): { service: PaasService | undefined; warnings: Issue[] } {
  const entries = Object.entries(config.services ?? {});
  const warnings = entries
    .filter(([key]) => !linkedResourceSlugs.includes(key))
    .map(([key]): Issue => {
      const warning = issue(
        pointer("services", key),
        "INVALID_PAAS_CONFIG",
        `No resource named "${key}" uses this repository`
      );
      warning.severity = "warning";
      return warning;
    });
  const service = config.services?.[resourceSlug] ?? (entries.length === 1 ? entries[0]?.[1] : undefined);
  return { service, warnings: entries.length === 1 ? [] : warnings };
}
