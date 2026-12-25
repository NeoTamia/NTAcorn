import { AcornError } from "@neotamia/ntacorn-contracts";

interface PostgresError {
  code?: string;
  constraint_name?: string;
}

// Drizzle wraps driver errors (DrizzleQueryError.cause); postgres.js exposes the SQLSTATE and the
// violated constraint.
function postgresError(error: unknown): PostgresError | undefined {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if (typeof current === "object" && current !== null && "code" in current && typeof current.code === "string")
      return current as PostgresError;
    if (typeof current !== "object") return undefined;
  }
  return undefined;
}

/**
 * True when the error is the violation of `constraint`: unique 23505, check 23514, foreign key 23503,
 * or 23001 when deleting a row an `ON DELETE RESTRICT` foreign key still references.
 */
export function isConstraintViolation(error: unknown, constraint?: string): boolean {
  const pg = postgresError(error);
  if (!pg || !["23505", "23514", "23503", "23001"].includes(pg.code ?? "")) return false;
  return constraint === undefined || pg.constraint_name === constraint;
}

export function constraintName(error: unknown): string | undefined {
  return postgresError(error)?.constraint_name;
}

/** A JSONB document read back does not match its contract: a server bug or a manual edit. */
export class CorruptRowError extends AcornError {
  constructor(table: string, column: string, id: string) {
    super("INTERNAL_ERROR", `Invalid ${column} in ${table} row ${id}`, { table, column, id });
  }
}
