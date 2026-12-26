import {
  AcornError,
  SecretProviderScopeSchema,
  SecretProviderSettingsSchema,
  SecretRefSchema,
  type CreateSecretProvider,
  type CreateSecretProviderBinding,
  type DeploymentSecretStore,
  type DeploymentSecretVersion,
  type ErrorCode,
  type FrozenSecret,
  type SecretProviderBinding,
  type SecretProviderConfig,
  type SecretProviderSettings,
  type SecretRef,
  type UpdateSecretProvider,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { deploymentSecretSnapshots, environments, secretProviderBindings, secretProviders } from "../schema";
import { productionSecretContext, type SecretCipher } from "./cipher";
import { compact, guarded, opt } from "./support";

// Repositories of lot AA (spec M5 3.2): secret providers and their bindings, and the frozen secrets
// of each deployment (M5-B, the pipeline's DeploymentSecretStore). Provider settings hold
// credentials: encrypted with the instance key, decrypted by `settings` only, never returned.

/** Fingerprint context of a secret: the same reference gives comparable fingerprints across deployments. */
export const secretFingerprintContext = (ref: SecretRef): string =>
  `secret/${ref.provider}/${ref.key}${ref.version === undefined ? "" : `@${ref.version}`}`;

export interface SecretProviderRepository {
  list(orgId: string): Promise<SecretProviderConfig[]>;
  findById(providerId: string): Promise<SecretProviderConfig | null>;
  /** SLUG_TAKEN when the organization already has a provider of that name. */
  create(orgId: string, input: CreateSecretProvider & { endpoint?: string | undefined }): Promise<SecretProviderConfig>;
  update(
    providerId: string,
    input: UpdateSecretProvider & { endpoint?: string | undefined }
  ): Promise<SecretProviderConfig>;
  remove(providerId: string): Promise<void>;
  /** Decrypted settings, for the provider implementation only: never returned, never logged. */
  settings(providerId: string): Promise<SecretProviderSettings | null>;
  listBindings(providerId: string): Promise<SecretProviderBinding[]>;
  bind(providerId: string, input: CreateSecretProviderBinding): Promise<SecretProviderBinding>;
  unbind(bindingId: string): Promise<void>;
  /** The binding of an environment: its own, else the one of its project; null without any. */
  bindingFor(providerId: string, environmentId: string): Promise<SecretProviderBinding | null>;
}

/** M5-B, implemented: the pipeline's DeploymentSecretStore, plus the versions the API shows. */
export interface DeploymentSecretRepository extends DeploymentSecretStore {
  versions(deploymentId: string): Promise<DeploymentSecretVersion[]>;
}

const NO_KEY = "Secrets need an instance key (ACORN_SECRET_KEY_FILE)";

/** The frozen secrets of each deployment (M5-B): write-once, values encrypted per deployment and key. */
export function createDeploymentSecretRepository(
  db: Database,
  cipher: SecretCipher | undefined
): DeploymentSecretRepository {
  const context = (deploymentId: string, key: string) =>
    productionSecretContext("deployment_secret_snapshots", `${deploymentId}/${key}`, "value");
  const rowsOf = (deploymentId: string) =>
    db
      .select()
      .from(deploymentSecretSnapshots)
      .where(eq(deploymentSecretSnapshots.deploymentId, deploymentId))
      .orderBy(asc(deploymentSecretSnapshots.key));
  return {
    async write(deploymentId, secrets: FrozenSecret[]) {
      if (secrets.length === 0) return [];
      if (!cipher?.fingerprint) throw new AcornError("UNSUPPORTED", NO_KEY);
      const rows = secrets.map(secret => ({
        deploymentId,
        key: secret.key,
        ref: secret.ref,
        version: secret.version ?? cipher.fingerprint?.(secret.value, secretFingerprintContext(secret.ref)) ?? "",
        value: cipher.encrypt(secret.value, context(deploymentId, secret.key)),
      }));
      const inserted = await guarded(
        {
          deployment_secret_snapshots_pkey: [
            "DEPLOYMENT_STATE_CONFLICT",
            `Deployment ${deploymentId} already has a secret snapshot`,
          ],
          deployment_secret_snapshots_deployment_id_deployments_id_fkey: [
            "DEPLOYMENT_NOT_FOUND",
            `Deployment ${deploymentId} not found`,
          ],
        },
        () =>
          db.transaction(async tx => {
            // Write-once (I6): a second snapshot of the same deployment is refused, even for other keys.
            const existing = await tx
              .select({ key: deploymentSecretSnapshots.key })
              .from(deploymentSecretSnapshots)
              .where(eq(deploymentSecretSnapshots.deploymentId, deploymentId))
              .limit(1);
            if (existing.length > 0)
              throw new AcornError(
                "DEPLOYMENT_STATE_CONFLICT",
                `Deployment ${deploymentId} already has a secret snapshot`
              );
            return tx.insert(deploymentSecretSnapshots).values(rows).returning();
          })
      );
      return inserted
        .toSorted((a, b) => a.key.localeCompare(b.key))
        .map(row => ({ key: row.key, ref: row.ref, version: row.version, createdAt: row.createdAt }));
    },
    async read(deploymentId) {
      const rows = await rowsOf(deploymentId);
      if (rows.length === 0) return null;
      if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
      return rows.map(row => {
        if (!Value.Check(SecretRefSchema, row.ref))
          throw new AcornError("INTERNAL_ERROR", `The secret snapshot of deployment ${deploymentId} is invalid`);
        // A fingerprint is not a provider version: a rollback keeps only what the provider gave.
        return {
          key: row.key,
          ref: row.ref,
          value: cipher.decrypt(row.value, context(deploymentId, row.key)),
          ...(row.version.startsWith("hmac:") ? {} : { version: row.version }),
        };
      });
    },
    async versions(deploymentId) {
      return (await rowsOf(deploymentId)).map(row => ({
        key: row.key,
        ref: row.ref,
        version: row.version,
        createdAt: row.createdAt,
      }));
    },
  };
}

type ProviderRow = typeof secretProviders.$inferSelect;
type BindingRow = typeof secretProviderBindings.$inferSelect;

const providerOf = (row: ProviderRow): SecretProviderConfig =>
  compact({
    id: row.id,
    orgId: row.orgId,
    kind: row.kind as SecretProviderConfig["kind"],
    name: row.name,
    endpoint: opt(row.endpoint),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

const bindingOf = (row: BindingRow): SecretProviderBinding =>
  compact({
    id: row.id,
    providerId: row.providerId,
    projectId: row.projectId,
    environmentId: opt(row.environmentId),
    scope: row.scope,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

const NAME_TAKEN: Record<string, [ErrorCode, string]> = {
  secret_providers_org_name_key: ["SLUG_TAKEN", "A secret provider of this name already exists"],
};

/** Secret providers of an organization and their bindings (spec M5 2). */
export function createSecretProviderRepository(
  db: Database,
  cipher: SecretCipher | undefined
): SecretProviderRepository {
  const settingsContext = (providerId: string) => productionSecretContext("secret_providers", providerId, "settings");
  const encrypt = (providerId: string, settings: SecretProviderSettings) => {
    if (!cipher) throw new AcornError("UNSUPPORTED", "Secret providers need an instance key (ACORN_SECRET_KEY_FILE)");
    return cipher.encrypt(JSON.stringify(settings), settingsContext(providerId));
  };
  const find = async (providerId: string) =>
    (await db.select().from(secretProviders).where(eq(secretProviders.id, providerId)).limit(1))[0];
  const required = async (providerId: string) => {
    const row = await find(providerId);
    if (!row) throw new AcornError("NOT_FOUND", `Secret provider ${providerId} not found`);
    return row;
  };

  return {
    async list(orgId) {
      return (
        await db
          .select()
          .from(secretProviders)
          .where(eq(secretProviders.orgId, orgId))
          .orderBy(asc(secretProviders.name))
      ).map(providerOf);
    },
    async findById(providerId) {
      const row = await find(providerId);
      return row ? providerOf(row) : null;
    },
    async create(orgId, input) {
      const id = Bun.randomUUIDv7();
      const [row] = await guarded(NAME_TAKEN, () =>
        db
          .insert(secretProviders)
          .values({
            id,
            orgId,
            kind: input.kind,
            name: input.name,
            endpoint: input.endpoint ?? null,
            settings: encrypt(id, input.settings),
          })
          .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "The secret provider was not created");
      return providerOf(row);
    },
    async update(providerId, input) {
      await required(providerId);
      const [row] = await guarded(NAME_TAKEN, () =>
        db
          .update(secretProviders)
          .set({
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.settings === undefined
              ? {}
              : { settings: encrypt(providerId, input.settings), endpoint: input.endpoint ?? null }),
            updatedAt: new Date(),
          })
          .where(eq(secretProviders.id, providerId))
          .returning()
      );
      if (!row) throw new AcornError("NOT_FOUND", `Secret provider ${providerId} not found`);
      return providerOf(row);
    },
    async remove(providerId) {
      await db.delete(secretProviders).where(eq(secretProviders.id, providerId));
    },
    async settings(providerId) {
      const row = await find(providerId);
      if (!row) return null;
      if (!cipher) throw new AcornError("UNSUPPORTED", "Secret providers need an instance key (ACORN_SECRET_KEY_FILE)");
      let parsed: unknown;
      try {
        parsed = JSON.parse(cipher.decrypt(row.settings, settingsContext(providerId)));
      } catch (error) {
        if (error instanceof AcornError) throw error;
        parsed = undefined;
      }
      if (!Value.Check(SecretProviderSettingsSchema, parsed))
        throw new AcornError("INTERNAL_ERROR", `The settings of secret provider ${providerId} are invalid`);
      return parsed;
    },
    async listBindings(providerId) {
      return (
        await db
          .select()
          .from(secretProviderBindings)
          .where(eq(secretProviderBindings.providerId, providerId))
          .orderBy(asc(secretProviderBindings.createdAt))
      ).map(bindingOf);
    },
    async bind(providerId, input) {
      const [row] = await guarded(
        {
          secret_provider_bindings_scope_key: [
            "CONFIG_CONFLICT",
            "The provider is already bound to this project or environment",
          ],
          secret_provider_bindings_provider_id_secret_providers_id_fkey: [
            "NOT_FOUND",
            `Secret provider ${providerId} not found`,
          ],
          secret_provider_bindings_project_id_projects_id_fkey: [
            "PROJECT_NOT_FOUND",
            `Project ${input.projectId} not found`,
          ],
          secret_provider_bindings_environment_id_environments_id_fkey: [
            "ENVIRONMENT_NOT_FOUND",
            `Environment ${input.environmentId} not found`,
          ],
        },
        () =>
          db
            .insert(secretProviderBindings)
            .values({
              id: Bun.randomUUIDv7(),
              providerId,
              projectId: input.projectId,
              environmentId: input.environmentId ?? null,
              scope: input.scope,
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "The binding was not created");
      return bindingOf(row);
    },
    async unbind(bindingId) {
      await db.delete(secretProviderBindings).where(eq(secretProviderBindings.id, bindingId));
    },
    async bindingFor(providerId, environmentId) {
      const [environment] = await db
        .select({ projectId: environments.projectId })
        .from(environments)
        .where(eq(environments.id, environmentId))
        .limit(1);
      if (!environment) return null;
      const rows = await db
        .select()
        .from(secretProviderBindings)
        .where(
          and(
            eq(secretProviderBindings.providerId, providerId),
            eq(secretProviderBindings.projectId, environment.projectId),
            or(eq(secretProviderBindings.environmentId, environmentId), isNull(secretProviderBindings.environmentId))
          )
        );
      // The environment's own binding wins over the project's.
      const row = rows.find(entry => entry.environmentId === environmentId) ?? rows[0];
      if (!row) return null;
      if (!Value.Check(SecretProviderScopeSchema, row.scope))
        throw new AcornError("INTERNAL_ERROR", `A binding of secret provider ${providerId} is invalid`);
      return bindingOf(row);
    },
  };
}

export function createSecretRepositories(db: Database, cipher: SecretCipher | undefined) {
  return {
    secretProviders: createSecretProviderRepository(db, cipher),
    deploymentSecrets: createDeploymentSecretRepository(db, cipher),
  };
}
