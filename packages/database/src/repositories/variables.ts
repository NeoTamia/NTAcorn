import { AcornError, isReservedEnvKey, type ConfigVariable, type Variable } from "@neotamia/ntacorn-contracts";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { Database } from "../client";
import { variables } from "../schema";
import type { VariableRepository, VariableScope } from "./catalog";
import type { SecretCipher } from "./cipher";
import { guarded } from "./support";

type VariableRow = typeof variables.$inferSelect;

/** Associated data of a secret: the ciphertext only decrypts for this scope and key. */
const secretContext = (row: Pick<VariableRow, "environmentId" | "resourceId" | "key">) =>
  `variables/${row.environmentId}/${row.resourceId ?? "-"}/${row.key}`;

const scopeFilter = (scope: VariableScope) =>
  and(
    eq(variables.environmentId, scope.environmentId),
    scope.resourceId ? eq(variables.resourceId, scope.resourceId) : isNull(variables.resourceId)
  );

/** Secret values never leave the repository through the API view (Q8). */
function toVariable(row: VariableRow): Variable {
  return row.isSecret
    ? { key: row.key, isSecret: true, updatedAt: row.updatedAt }
    : { key: row.key, value: row.value, isSecret: false, updatedAt: row.updatedAt };
}

export function createVariableRepository(db: Database, cipher: SecretCipher | undefined): VariableRepository {
  const list = async (scope: VariableScope) =>
    (await db.select().from(variables).where(scopeFilter(scope)).orderBy(asc(variables.key))).map(toVariable);

  return {
    list,
    async replace(scope, input) {
      const seen = new Set<string>();
      for (const variable of input) {
        if (isReservedEnvKey(variable.key))
          throw new AcornError("VALIDATION_ERROR", `${variable.key}: the ACORN_ prefix is reserved (I14)`);
        if (seen.has(variable.key)) throw new AcornError("VALIDATION_ERROR", `${variable.key} is listed twice`);
        seen.add(variable.key);
      }
      if (!cipher && input.some(variable => variable.isSecret && variable.value !== undefined))
        throw new AcornError("UNSUPPORTED", "Secret variables need an instance key (ACORN_SECRET_KEY_FILE)");
      await guarded(
        {
          variables_environment_id_environments_id_fkey: [
            "ENVIRONMENT_NOT_FOUND",
            `Environment ${scope.environmentId} not found`,
          ],
          variables_resource_id_resources_id_fkey: ["RESOURCE_NOT_FOUND", `Resource ${scope.resourceId} not found`],
          variables_key_not_reserved: ["VALIDATION_ERROR", "The ACORN_ prefix is reserved (I14)"],
          variables_key_format: ["VALIDATION_ERROR", "Invalid variable key (I14)"],
        },
        () =>
          db.transaction(async tx => {
            // Read under the transaction: a kept secret reuses the ciphertext stored right now.
            const stored = new Map(
              (await tx.select().from(variables).where(scopeFilter(scope)).for("update")).map(row => [row.key, row])
            );
            const rows = input.map(variable => {
              const row = {
                id: Bun.randomUUIDv7(),
                environmentId: scope.environmentId,
                resourceId: scope.resourceId ?? null,
                key: variable.key,
                isSecret: variable.isSecret ?? false,
              };
              if (variable.value === undefined) {
                // The API never returns secret values: an absent value keeps the stored secret. The
                // ciphertext stays valid because its associated data is the same scope and key.
                const previous = stored.get(variable.key);
                if (!row.isSecret || !previous?.isSecret)
                  throw new AcornError(
                    "VALIDATION_ERROR",
                    `${variable.key}: a value is required unless the variable is an existing secret`
                  );
                return { ...row, value: previous.value };
              }
              // `cipher` is defined whenever a new secret value is present (checked above).
              const value =
                row.isSecret && cipher ? cipher.encrypt(variable.value, secretContext(row)) : variable.value;
              return { ...row, value };
            });
            await tx.delete(variables).where(scopeFilter(scope));
            if (rows.length > 0) await tx.insert(variables).values(rows);
          })
      );
      return list(scope);
    },
    async resolve(scope) {
      const rows = await db
        .select()
        .from(variables)
        .where(
          and(
            eq(variables.environmentId, scope.environmentId),
            or(isNull(variables.resourceId), eq(variables.resourceId, scope.resourceId))
          )
        )
        .orderBy(asc(variables.key));
      return rows.map((row): ConfigVariable => ({
        key: row.key,
        value: row.isSecret ? decrypt(cipher, row) : row.value,
        isSecret: row.isSecret,
        level: row.resourceId ? "resource" : "environment",
      }));
    },
  };
}

function decrypt(cipher: SecretCipher | undefined, row: VariableRow): string {
  if (!cipher) throw new AcornError("UNSUPPORTED", "Secret variables need an instance key (ACORN_SECRET_KEY_FILE)");
  return cipher.decrypt(row.value, secretContext(row));
}
