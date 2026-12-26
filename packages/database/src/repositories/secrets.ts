import {
  AcornError,
  SecretRefSchema,
  type CreateSecretProvider,
  type CreateSecretProviderBinding,
  type DeploymentSecretStore,
  type DeploymentSecretVersion,
  type FrozenSecret,
  type SecretProviderBinding,
  type SecretProviderConfig,
  type SecretProviderSettings,
  type SecretRef,
  type UpdateSecretProvider,
} from "@neotamia/ntacorn-contracts";
import { asc, eq } from "drizzle-orm";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { deploymentSecretSnapshots } from "../schema";
import { productionSecretContext, type SecretCipher } from "./cipher";
import { guarded, notImplemented } from "./support";

// Repositories of lot AA (spec M5 3.2): secret providers and their bindings (skeleton), and the
// frozen secrets of each deployment (M5-B, implemented: the pipeline's DeploymentSecretStore).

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

export function createSecretRepositories(db: Database, cipher: SecretCipher | undefined) {
  return {
    secretProviders: notImplemented<SecretProviderRepository>("secretProviders"),
    deploymentSecrets: createDeploymentSecretRepository(db, cipher),
  };
}
