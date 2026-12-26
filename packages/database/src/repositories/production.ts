import {
  AcornError,
  SecretRefSchema,
  type BackupDestinationConfig,
  type BackupDestinationSettings,
  type BackupPolicy,
  type BackupRun,
  type BackupRunStatus,
  type BackupRunTrigger,
  type CreateBackupDestination,
  type CreateBackupPolicy,
  type CreateNotificationChannel,
  type CreateNotificationRule,
  type CreateSecretProvider,
  type CreateSecretProviderBinding,
  type DeploymentError,
  type DeploymentSecretStore,
  type DeploymentSecretVersion,
  type EdgeStatsHourly,
  type EdgeStatsQuery,
  type FrozenSecret,
  type ManualCertificate,
  type NotificationChannel,
  type NotificationChannelSettings,
  type NotificationEvent,
  type NotificationRule,
  type PutSeedPolicy,
  type SecretProviderBinding,
  type SecretProviderConfig,
  type SecretProviderSettings,
  type SecretRef,
  type SeedPolicy,
  type UpdateBackupDestination,
  type UpdateBackupPolicy,
  type UpdateNotificationChannel,
  type UpdateNotificationRule,
  type UpdateSecretProvider,
} from "@neotamia/ntacorn-contracts";
import { asc, eq } from "drizzle-orm";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { deploymentSecretSnapshots } from "../schema";
import type { SecretCipher } from "./cipher";
import { guarded, notImplemented } from "./support";

// Repositories of M5 (spec M5 2). The secret snapshots of the pipeline (M5-B) are implemented; the
// others are typed proxies that throw NOT_IMPLEMENTED until their lot implements them (AA secrets,
// AB edge statistics, AC notifications, AD backups and seeds, AE manual certificates). Credentials,
// frozen values and keys are encrypted with the instance cipher and `productionSecretContext` as
// associated data, like the Git secrets (M3-C).

/** Associated data of an encrypted column of the M5 tables, for SecretCipher.encrypt and decrypt. */
export const productionSecretContext = (
  table:
    | "secret_providers"
    | "deployment_secret_snapshots"
    | "notification_channels"
    | "backup_destinations"
    | "manual_certificates",
  id: string,
  column: "settings" | "value" | "key_pem"
): string => `${table}/${id}/${column}`;

/** Fingerprint context of a secret: the same reference gives comparable fingerprints across deployments. */
export const secretFingerprintContext = (ref: SecretRef): string =>
  `secret/${ref.provider}/${ref.key}${ref.version === undefined ? "" : `@${ref.version}`}`;

// Secret providers (lot AA).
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

// Notifications (lot AC).
export interface NotificationChannelRepository {
  list(orgId: string): Promise<NotificationChannel[]>;
  findById(channelId: string): Promise<NotificationChannel | null>;
  create(orgId: string, input: CreateNotificationChannel): Promise<NotificationChannel>;
  update(channelId: string, input: UpdateNotificationChannel): Promise<NotificationChannel>;
  remove(channelId: string): Promise<void>;
  /** Decrypted settings, for the notifier only. */
  settings(channelId: string): Promise<NotificationChannelSettings | null>;
  markSent(channelId: string, at: Date): Promise<void>;
}

export interface NotificationRuleRepository {
  /** The organization's rules; with `projectId`, that project's only. */
  list(orgId: string, options?: { projectId?: string | undefined }): Promise<NotificationRule[]>;
  findById(ruleId: string): Promise<NotificationRule | null>;
  create(orgId: string, projectId: string | undefined, input: CreateNotificationRule): Promise<NotificationRule>;
  update(ruleId: string, input: UpdateNotificationRule): Promise<NotificationRule>;
  remove(ruleId: string): Promise<void>;
  /** Enabled rules of the organization and of the project that follow `event`; the filter is the caller's. */
  following(
    event: NotificationEvent,
    scope: { orgId: string; projectId?: string | undefined }
  ): Promise<NotificationRule[]>;
}

// Backups and seeds (lot AD).
export interface BackupDestinationRepository {
  list(orgId: string): Promise<BackupDestinationConfig[]>;
  findById(destinationId: string): Promise<BackupDestinationConfig | null>;
  create(orgId: string, input: CreateBackupDestination & { location: string }): Promise<BackupDestinationConfig>;
  update(
    destinationId: string,
    input: UpdateBackupDestination & { location?: string | undefined }
  ): Promise<BackupDestinationConfig>;
  /** CONFIG_CONFLICT while a policy uses it (RESTRICT). */
  remove(destinationId: string): Promise<void>;
  settings(destinationId: string): Promise<BackupDestinationSettings | null>;
}

export interface BackupPolicyRepository {
  listForResource(resourceId: string): Promise<BackupPolicy[]>;
  findById(policyId: string): Promise<BackupPolicy | null>;
  create(resourceId: string, input: CreateBackupPolicy & { nextRunAt?: Date | undefined }): Promise<BackupPolicy>;
  update(policyId: string, input: UpdateBackupPolicy & { nextRunAt?: Date | undefined }): Promise<BackupPolicy>;
  remove(policyId: string): Promise<void>;
  /** Enabled policies whose `nextRunAt` is past, oldest first. */
  due(now: Date, limit: number): Promise<BackupPolicy[]>;
  /** Records a run's start and the next occurrence of the schedule. */
  scheduled(policyId: string, times: { lastRunAt: Date; nextRunAt: Date }): Promise<void>;
}

export interface BackupRunRepository {
  list(policyId: string, options?: { limit?: number | undefined }): Promise<BackupRun[]>;
  findById(runId: string): Promise<BackupRun | null>;
  /** A `queued` run; null when the policy already has one queued or running (one at a time). */
  start(input: {
    policyId: string;
    resourceId: string;
    trigger: BackupRunTrigger;
    encrypted: boolean;
  }): Promise<BackupRun | null>;
  update(
    runId: string,
    patch: {
      status: BackupRunStatus;
      key?: string | undefined;
      sizeBytes?: number | undefined;
      durationMs?: number | undefined;
      error?: DeploymentError | undefined;
    }
  ): Promise<BackupRun>;
  /** Succeeded runs of the policy beyond its retention (count and age), oldest first. */
  beyondRetention(policyId: string, now: Date): Promise<BackupRun[]>;
  remove(runId: string): Promise<void>;
}

export interface SeedPolicyRepository {
  get(projectId: string): Promise<SeedPolicy | null>;
  put(projectId: string, input: PutSeedPolicy): Promise<SeedPolicy>;
  remove(projectId: string): Promise<void>;
}

// Manual certificates (lot AE).
export interface ManualCertificateInput {
  hosts: string[];
  subject: string;
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  fingerprint: string;
  /** Leaf then chain. */
  certificatePem: string;
  /** Clear: the repository encrypts it. */
  keyPem: string;
}

export interface ManualCertificateRepository {
  findByDomain(domainId: string): Promise<ManualCertificate | null>;
  findById(certificateId: string): Promise<ManualCertificate | null>;
  /** Replaces the domain's certificate. */
  save(domainId: string, input: ManualCertificateInput): Promise<ManualCertificate>;
  remove(domainId: string): Promise<void>;
  /** The PEMs, key decrypted, for the agent only. */
  material(certificateId: string): Promise<{ certificatePem: string; keyPem: string } | null>;
  expiringBefore(date: Date): Promise<ManualCertificate[]>;
}

// Edge statistics (lot AB).
export interface EdgeStatsRepository {
  /** Adds the counts of each row to the stored hour (one statement); p95 is the larger one. */
  record(rows: EdgeStatsHourly[]): Promise<void>;
  list(query: EdgeStatsQuery & { since: Date; until: Date }): Promise<EdgeStatsHourly[]>;
  /** Deletes the hours before `before` (retention). Returns how many went. */
  purge(before: Date): Promise<number>;
}

export interface ProductionRepositories {
  secretProviders: SecretProviderRepository;
  deploymentSecrets: DeploymentSecretRepository;
  notificationChannels: NotificationChannelRepository;
  notificationRules: NotificationRuleRepository;
  backupDestinations: BackupDestinationRepository;
  backupPolicies: BackupPolicyRepository;
  backupRuns: BackupRunRepository;
  seedPolicies: SeedPolicyRepository;
  manualCertificates: ManualCertificateRepository;
  edgeStats: EdgeStatsRepository;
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

export function createProductionRepositories(db: Database, cipher: SecretCipher | undefined): ProductionRepositories {
  return {
    secretProviders: notImplemented<SecretProviderRepository>("secretProviders"),
    deploymentSecrets: createDeploymentSecretRepository(db, cipher),
    notificationChannels: notImplemented<NotificationChannelRepository>("notificationChannels"),
    notificationRules: notImplemented<NotificationRuleRepository>("notificationRules"),
    backupDestinations: notImplemented<BackupDestinationRepository>("backupDestinations"),
    backupPolicies: notImplemented<BackupPolicyRepository>("backupPolicies"),
    backupRuns: notImplemented<BackupRunRepository>("backupRuns"),
    seedPolicies: notImplemented<SeedPolicyRepository>("seedPolicies"),
    manualCertificates: notImplemented<ManualCertificateRepository>("manualCertificates"),
    edgeStats: notImplemented<EdgeStatsRepository>("edgeStats"),
  };
}
