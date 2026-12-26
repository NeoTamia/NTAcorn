import {
  AcornError,
  isReservedEnvKey,
  validateVariableInputs,
  type ConfigVariable,
  type Variable,
  type VariableProfile,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { Database } from "../client";
import { variables } from "../schema";
import type { VariableRepository, VariableScope } from "./catalog";
import type { SecretCipher } from "./cipher";
import { guarded } from "./support";

type VariableRow = typeof variables.$inferSelect;

/** Associated data of a secret: the ciphertext only decrypts for this scope and key. */
const secretContext = (row: Pick<VariableRow, "environmentId" | "resourceId" | "key" | "profile">) =>
  // `default` keeps the M1 form, so the secrets stored before profiles still decrypt.
  `variables/${row.environmentId}/${row.resourceId ?? "-"}/${row.key}${row.profile === "default" ? "" : `#${row.profile}`}`;

const scopeFilter = (scope: VariableScope) =>
  and(
    eq(variables.environmentId, scope.environmentId),
    scope.resourceId ? eq(variables.resourceId, scope.resourceId) : isNull(variables.resourceId),
    eq(variables.profile, scope.profile ?? "default")
  );

/** Secret values never leave the repository through the API view (Q8); a provider reference does (M5). */
function toVariable(row: VariableRow): Variable {
  const profile = row.profile as VariableProfile;
  return row.isSecret
    ? {
        key: row.key,
        isSecret: true,
        profile,
        ...(row.secretRef ? { secretRef: row.secretRef } : {}),
        ...(row.mountPath ? { mountPath: row.mountPath } : {}),
        updatedAt: row.updatedAt,
      }
    : { key: row.key, value: row.value, isSecret: false, profile, updatedAt: row.updatedAt };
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
      const invalid = validateVariableInputs(input)[0];
      if (invalid)
        throw new AcornError("VALIDATION_ERROR", `${invalid.path}: ${invalid.message}`, { path: invalid.path });
      if (!cipher && input.some(variable => variable.isSecret && variable.value !== undefined && !variable.secretRef))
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
                profile: scope.profile ?? "default",
                key: variable.key,
                // M5: a provider reference is a secret whatever `isSecret` says, and stores no value.
                isSecret: (variable.isSecret ?? false) || variable.secretRef !== undefined,
                secretRef: variable.secretRef ?? null,
                mountPath: variable.mountPath ?? null,
              };
              if (variable.secretRef) return { ...row, value: "" };
              if (variable.value === undefined) {
                // The API never returns secret values: an absent value keeps the stored secret. The
                // ciphertext stays valid because its associated data is the same scope and key.
                const previous = stored.get(variable.key);
                if (!row.isSecret || !previous?.isSecret || previous.secretRef)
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
            or(isNull(variables.resourceId), eq(variables.resourceId, scope.resourceId)),
            scope.preview ? undefined : eq(variables.profile, "default")
          )
        )
        .orderBy(asc(variables.key));
      // NTA-25: in a preview environment the `preview` profile applies over `default`, level by level.
      const chosen = new Map<string, VariableRow>();
      for (const row of rows) {
        const slot = `${row.resourceId ? "resource" : "environment"}/${row.key}`;
        const current = chosen.get(slot);
        if (!current || (current.profile === "default" && row.profile === "preview")) chosen.set(slot, row);
      }
      return [...chosen.values()].map((row): ConfigVariable => ({
        key: row.key,
        // A provider reference has no value here: the secrets step resolves it at apply time (M5-A).
        value: row.secretRef ? "" : row.isSecret ? decrypt(cipher, row) : row.value,
        isSecret: row.isSecret,
        level: row.resourceId ? "resource" : "environment",
        ...(row.secretRef ? { secretRef: row.secretRef } : {}),
        ...(row.mountPath ? { mountPath: row.mountPath } : {}),
      }));
    },
    async copy(from, to) {
      const rows = await db.select().from(variables).where(scopeFilter(from)).orderBy(asc(variables.key));
      const copies = rows.map(row => {
        const target = {
          id: Bun.randomUUIDv7(),
          environmentId: to.environmentId,
          resourceId: to.resourceId ?? null,
          profile: to.profile ?? "default",
          key: row.key,
          isSecret: row.isSecret,
          secretRef: row.secretRef,
          mountPath: row.mountPath,
        };
        if (!row.isSecret || row.secretRef) return { ...target, value: row.value };
        // The associated data names the scope: a secret is encrypted again for its new one.
        if (!cipher)
          throw new AcornError("UNSUPPORTED", "Secret variables need an instance key (ACORN_SECRET_KEY_FILE)");
        return { ...target, value: cipher.encrypt(decrypt(cipher, row), secretContext(target)) };
      });
      await db.transaction(async tx => {
        await tx.delete(variables).where(scopeFilter(to));
        if (copies.length > 0) await tx.insert(variables).values(copies);
      });
      return copies.length;
    },
  };
}

function decrypt(cipher: SecretCipher | undefined, row: VariableRow): string {
  if (!cipher) throw new AcornError("UNSUPPORTED", "Secret variables need an instance key (ACORN_SECRET_KEY_FILE)");
  return cipher.decrypt(row.value, secretContext(row));
}
