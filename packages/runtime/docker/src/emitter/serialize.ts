import type { ComposeFile } from "./types";

// Deterministic YAML: keys sorted at every level, array order kept (it carries meaning, such as a
// command's arguments). Bun.YAML quotes strings YAML would read as another type ("true", "1").
// Compose interpolates `$` in every value, which would corrupt bcrypt hashes (basic auth labels)
// or any `$` in a variable or argument: each one is written `$$`, which Compose reads back as `$`.

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function sortKeys(value: unknown): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, sortKeys(entry)])
    );
  if (typeof value === "string") return value.replaceAll("$", () => "$$");
  return value as Json;
}

/** YAML with sorted keys (Bun.YAML.stringify), byte for byte the same for the same file. */
export function serializeCompose(file: ComposeFile): string {
  return `${Bun.YAML.stringify(sortKeys(file), null, 2)}\n`;
}
