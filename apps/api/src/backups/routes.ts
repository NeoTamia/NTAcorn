import {
  AcceptedSchema,
  BackupDestinationConfigSchema,
  BackupDestinationListSchema,
  BackupDestinationParamsSchema,
  BackupPolicyListSchema,
  BackupPolicyParamsSchema,
  BackupPolicySchema,
  BackupRunListSchema,
  BackupRunParamsSchema,
  BackupRunSchema,
  CreateBackupDestinationSchema,
  CreateBackupPolicySchema,
  ProjectParamsSchema,
  PutSeedPolicySchema,
  ResourceParamsSchema,
  RestoreBackupSchema,
  SeedPolicySchema,
  UpdateBackupDestinationSchema,
  UpdateBackupPolicySchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { BackupService } from "./service";

/** Backup destinations, policies, runs, restores and preview seeds (lot AD). Behind the guard of routes/v1.ts. */
export function backupRoutes({ authenticator, backups }: { authenticator: Authenticator; backups: BackupService }) {
  return (
    new Elysia({ name: "api-v1-backups" })
      .use(principalPlugin(authenticator))
      .get("/backup-destinations", { response: responses({ 200: BackupDestinationListSchema }) }, ({ principal }) =>
        backups.destinations(requirePrincipal(principal))
      )
      .post(
        "/backup-destinations",
        { body: CreateBackupDestinationSchema, response: responses({ 201: BackupDestinationConfigSchema }) },
        async ({ principal, body, status }) =>
          status(201, await backups.createDestination(requirePrincipal(principal), body))
      )
      .get(
        "/backup-destinations/:destinationId",
        { params: BackupDestinationParamsSchema, response: responses({ 200: BackupDestinationConfigSchema }) },
        ({ principal, params }) => backups.destination(requirePrincipal(principal), params.destinationId)
      )
      .patch(
        "/backup-destinations/:destinationId",
        {
          params: BackupDestinationParamsSchema,
          body: UpdateBackupDestinationSchema,
          response: responses({ 200: BackupDestinationConfigSchema }),
        },
        ({ principal, params, body }) =>
          backups.updateDestination(requirePrincipal(principal), params.destinationId, body)
      )
      .delete(
        "/backup-destinations/:destinationId",
        { params: BackupDestinationParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ principal, params, status }) =>
          status(202, await backups.removeDestination(requirePrincipal(principal), params.destinationId))
      )
      .get(
        "/resources/:resourceId/backup-policies",
        { params: ResourceParamsSchema, response: responses({ 200: BackupPolicyListSchema }) },
        ({ params }) => backups.policies(params.resourceId)
      )
      .post(
        "/resources/:resourceId/backup-policies",
        {
          params: ResourceParamsSchema,
          body: CreateBackupPolicySchema,
          response: responses({ 201: BackupPolicySchema }),
        },
        async ({ principal, params, body, status }) =>
          status(201, await backups.createPolicy(requirePrincipal(principal), params.resourceId, body))
      )
      .get(
        "/backup-policies/:policyId",
        { params: BackupPolicyParamsSchema, response: responses({ 200: BackupPolicySchema }) },
        ({ params }) => backups.policy(params.policyId)
      )
      .patch(
        "/backup-policies/:policyId",
        {
          params: BackupPolicyParamsSchema,
          body: UpdateBackupPolicySchema,
          response: responses({ 200: BackupPolicySchema }),
        },
        ({ principal, params, body }) => backups.updatePolicy(requirePrincipal(principal), params.policyId, body)
      )
      .delete(
        "/backup-policies/:policyId",
        { params: BackupPolicyParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ principal, params, status }) =>
          status(202, await backups.removePolicy(requirePrincipal(principal), params.policyId))
      )
      .post(
        "/backup-policies/:policyId/run",
        { params: BackupPolicyParamsSchema, response: responses({ 202: BackupRunSchema }) },
        async ({ principal, params, status }) =>
          status(202, await backups.runNow(requirePrincipal(principal), params.policyId))
      )
      .get(
        "/backup-policies/:policyId/runs",
        { params: BackupPolicyParamsSchema, response: responses({ 200: BackupRunListSchema }) },
        ({ params }) => backups.runs(params.policyId)
      )
      .get(
        "/backup-runs/:runId",
        { params: BackupRunParamsSchema, response: responses({ 200: BackupRunSchema }) },
        ({ params }) => backups.run(params.runId)
      )
      .post(
        "/backup-runs/:runId/restore",
        { params: BackupRunParamsSchema, body: RestoreBackupSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ principal, params, body, status }) =>
          status(202, await backups.restore(requirePrincipal(principal), params.runId, body))
      )
      // M5-K: the seed of the project's preview policy.
      .get(
        "/projects/:projectId/preview-policy/seed",
        { params: ProjectParamsSchema, response: responses({ 200: SeedPolicySchema }) },
        ({ params }) => backups.seedPolicy(params.projectId)
      )
      .put(
        "/projects/:projectId/preview-policy/seed",
        { params: ProjectParamsSchema, body: PutSeedPolicySchema, response: responses({ 200: SeedPolicySchema }) },
        ({ principal, params, body }) => backups.putSeedPolicy(requirePrincipal(principal), params.projectId, body)
      )
      .delete(
        "/projects/:projectId/preview-policy/seed",
        { params: ProjectParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ principal, params, status }) =>
          status(202, await backups.removeSeedPolicy(requirePrincipal(principal), params.projectId))
      )
  );
}
