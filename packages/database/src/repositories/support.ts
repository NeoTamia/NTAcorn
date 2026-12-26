import { AcornError, type ErrorCode } from "@neotamia/ntacorn-contracts";
import type { Database } from "../client";
import { constraintName, isConstraintViolation } from "../errors";

/** The database or an open transaction: repositories share helpers between both. */
export type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Null columns become absent properties: API bodies are strict and never carry `null` for an optional field. */
export const opt = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

/** Drops undefined properties, so a strict response schema never sees an explicit `undefined`. */
export function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/**
 * Maps a constraint violation to its stable error code, or rethrows the error untouched. The
 * constraints guarantee the invariants (spec 2.3); this only translates their violation.
 */
export function rethrowConstraint(error: unknown, codes: Record<string, [ErrorCode, string]>): never {
  if (isConstraintViolation(error)) {
    const mapped = codes[constraintName(error) ?? ""];
    if (mapped) throw new AcornError(mapped[0], mapped[1]);
  }
  throw error;
}

/** Runs `operation`, translating the listed constraint violations. */
export async function guarded<T>(codes: Record<string, [ErrorCode, string]>, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    return rethrowConstraint(error, codes);
  }
}

/**
 * A repository whose every method throws NOT_IMPLEMENTED, until the lot that owns it implements
 * it. The proxy keeps a skeleton short and typed by its interface.
 */
export function notImplemented<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, method) {
      if (typeof method !== "string" || method === "then") return undefined;
      return async () => {
        throw new AcornError("NOT_IMPLEMENTED", `${name}.${method} is not implemented yet`);
      };
    },
  });
}
