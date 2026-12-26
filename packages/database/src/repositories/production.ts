import type { Database } from "../client";
import {
  createBackupRepositories,
  type BackupDestinationRepository,
  type BackupPolicyRepository,
  type BackupRunRepository,
  type PreviewSeedRepository,
  type SeedPolicyRepository,
} from "./backups";
import {
  createCertificateRepositories,
  type CertificateAlertRepository,
  type ManualCertificateRepository,
} from "./certificates";
import type { SecretCipher } from "./cipher";
import {
  createNotificationRepositories,
  type NotificationChannelRepository,
  type NotificationRuleRepository,
} from "./notifications";
import { createObservabilityRepositories, type EdgeStatsRepository } from "./observability";
import { createSecretRepositories, type DeploymentSecretRepository, type SecretProviderRepository } from "./secrets";

// Repositories of M5 (spec M5 2), one file per lot so that the lots never edit the same file:
// secrets.ts (AA), observability.ts (AB), notifications.ts (AC), backups.ts (AD), certificates.ts
// (AE). The frozen secrets of the pipeline (M5-B), the notifications (AC), the edge statistics (AB)
// and the manual certificates (AE) are implemented; the others are typed proxies that throw
// NOT_IMPLEMENTED. Credentials, frozen values and keys are encrypted with the
// instance cipher and `productionSecretContext` as associated data, like the Git secrets (M3-C).

export interface ProductionRepositories {
  secretProviders: SecretProviderRepository;
  deploymentSecrets: DeploymentSecretRepository;
  notificationChannels: NotificationChannelRepository;
  notificationRules: NotificationRuleRepository;
  backupDestinations: BackupDestinationRepository;
  backupPolicies: BackupPolicyRepository;
  backupRuns: BackupRunRepository;
  seedPolicies: SeedPolicyRepository;
  previewSeeds: PreviewSeedRepository;
  manualCertificates: ManualCertificateRepository;
  certificateAlerts: CertificateAlertRepository;
  edgeStats: EdgeStatsRepository;
}

export function createProductionRepositories(db: Database, cipher: SecretCipher | undefined): ProductionRepositories {
  return {
    ...createSecretRepositories(db, cipher),
    ...createObservabilityRepositories(db),
    ...createNotificationRepositories(db, cipher),
    ...createBackupRepositories(db, cipher),
    ...createCertificateRepositories(db, cipher),
  };
}
