import type {
  BackupDestinationConfig,
  BackupDestinationSettings,
  BackupPolicy,
  BackupRun,
  BackupRunStatus,
  BackupRunTrigger,
  CreateBackupDestination,
  CreateBackupPolicy,
  DeploymentError,
  PutSeedPolicy,
  SeedPolicy,
  UpdateBackupDestination,
  UpdateBackupPolicy,
} from "@neotamia/ntacorn-contracts";
import { notImplemented } from "./support";

// Repositories of lot AD (spec M5 3.2, M5-I, M5-K): backup destinations, policies and runs, and the
// seed of preview policies. Typed proxies that throw NOT_IMPLEMENTED until AD implements them.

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

export function createBackupRepositories() {
  return {
    backupDestinations: notImplemented<BackupDestinationRepository>("backupDestinations"),
    backupPolicies: notImplemented<BackupPolicyRepository>("backupPolicies"),
    backupRuns: notImplemented<BackupRunRepository>("backupRuns"),
    seedPolicies: notImplemented<SeedPolicyRepository>("seedPolicies"),
  };
}
