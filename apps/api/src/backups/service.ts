import {
  AcornError,
  type BackupDestinationConfig,
  type BackupDestinationList,
  type BackupPolicy,
  type BackupPolicyList,
  type BackupRun,
  type BackupRunList,
  type CreateBackupDestination,
  type CreateBackupPolicy,
  type Principal,
  type PutSeedPolicy,
  type RestoreBackup,
  type SeedPolicy,
  type UpdateBackupDestination,
  type UpdateBackupPolicy,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

// Backups, restores and preview seeds (lot AD, spec M5 3.2, M5-I, M5-K), on the backup and seed
// repositories. The cron scheduler, the retention and the pre-deployment backup belong here too.
// Answers 501 until AD.

const later = (what: string): never => {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AD)`);
};

export interface BackupService {
  destinations(principal: Principal): Promise<BackupDestinationList>;
  destination(principal: Principal, destinationId: string): Promise<BackupDestinationConfig>;
  createDestination(principal: Principal, input: CreateBackupDestination): Promise<BackupDestinationConfig>;
  updateDestination(
    principal: Principal,
    destinationId: string,
    input: UpdateBackupDestination
  ): Promise<BackupDestinationConfig>;
  removeDestination(principal: Principal, destinationId: string): Promise<{ status: "accepted" }>;
  policies(resourceId: string): Promise<BackupPolicyList>;
  policy(policyId: string): Promise<BackupPolicy>;
  createPolicy(principal: Principal, resourceId: string, input: CreateBackupPolicy): Promise<BackupPolicy>;
  updatePolicy(principal: Principal, policyId: string, input: UpdateBackupPolicy): Promise<BackupPolicy>;
  removePolicy(principal: Principal, policyId: string): Promise<{ status: "accepted" }>;
  /** Queues a manual backup; CONFIG_CONFLICT while one of the policy is queued or running. */
  runNow(principal: Principal, policyId: string): Promise<BackupRun>;
  runs(policyId: string): Promise<BackupRunList>;
  run(runId: string): Promise<BackupRun>;
  restore(principal: Principal, runId: string, input: RestoreBackup): Promise<{ status: "accepted" }>;
  seedPolicy(projectId: string): Promise<SeedPolicy>;
  putSeedPolicy(principal: Principal, projectId: string, input: PutSeedPolicy): Promise<SeedPolicy>;
  removeSeedPolicy(principal: Principal, projectId: string): Promise<{ status: "accepted" }>;
}

export function createBackupService(_dependencies: ControlPlaneDependencies): BackupService {
  return {
    destinations: async () => later("Listing backup destinations"),
    destination: async () => later("Reading a backup destination"),
    createDestination: async () => later("Creating a backup destination"),
    updateDestination: async () => later("Updating a backup destination"),
    removeDestination: async () => later("Removing a backup destination"),
    policies: async () => later("Listing backup policies"),
    policy: async () => later("Reading a backup policy"),
    createPolicy: async () => later("Creating a backup policy"),
    updatePolicy: async () => later("Updating a backup policy"),
    removePolicy: async () => later("Removing a backup policy"),
    runNow: async () => later("Running a backup"),
    runs: async () => later("Listing backup runs"),
    run: async () => later("Reading a backup run"),
    restore: async () => later("Restoring a backup"),
    seedPolicy: async () => later("Reading a seed policy"),
    putSeedPolicy: async () => later("Writing a seed policy"),
    removeSeedPolicy: async () => later("Removing a seed policy"),
  };
}
