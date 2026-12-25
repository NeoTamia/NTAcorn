import { AcornError, schemaIssues } from "@neotamia/ntacorn-contracts";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { CorruptRowError } from "./errors";

/** Validates a JSONB document before it is written. */
export function toJsonb<T extends TSchema>(schema: T, value: Static<T>, column: string): Static<T> {
  if (!Value.Check(schema, value)) {
    const first = schemaIssues(schema, value)[0];
    throw new AcornError(
      "VALIDATION_ERROR",
      `Invalid ${column}${first ? ` at ${first.path || "/"}: ${first.message}` : ""}`
    );
  }
  return value;
}

/** Validates a JSONB document read back; null stays undefined. */
export function fromJsonb<T extends TSchema>(
  schema: T,
  value: unknown,
  location: { table: string; column: string; id: string }
): Static<T> | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Value.Check(schema, value)) throw new CorruptRowError(location.table, location.column, location.id);
  return value as Static<T>;
}
