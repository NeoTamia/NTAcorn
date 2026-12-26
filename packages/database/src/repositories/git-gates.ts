import {
  AcornError,
  DEFAULT_PREVIEW_MAX_CONCURRENT,
  DEFAULT_PREVIEW_TTL,
  type ExternalDeployment,
  type ExternalDeploymentState,
  type GitProviderKind,
  type PendingTrigger,
  type PendingTriggerReason,
  type PendingTriggerWait,
  type PreviewPolicy,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import type { Database } from "../client";
import {
  deployments,
  environments,
  externalDeployments,
  pendingTriggers,
  previewPolicies,
  repositoryLinks,
  resources,
} from "../schema";
import type { SecretCipher } from "./cipher";
import {
  gitSecretContext,
  type ExternalDeploymentRepository,
  type PendingTriggerRepository,
  type PreviewPolicyRepository,
} from "./git";
import { toRepositoryLink } from "./git-links";
import { compact, guarded, opt } from "./support";

// Preview policies (M3-F, M3-G), the triggers held by the CI gate or an approval (M3-H, I34, I35)
// and the provider deployments that mirror NTAcorn deployments (NTA-19).

type PolicyRow = typeof previewPolicies.$inferSelect;
type PendingRow = typeof pendingTriggers.$inferSelect;
type ExternalRow = typeof externalDeployments.$inferSelect;

interface StoredBasicAuth {
  user: string;
  password: string;
}

function parseBasicAuth(text: string): StoredBasicAuth {
  const value = JSON.parse(text) as Partial<StoredBasicAuth>;
  if (typeof value.user !== "string" || typeof value.password !== "string")
    throw new AcornError("INTERNAL_ERROR", "The preview basic auth cannot be read");
  return { user: value.user, password: value.password };
}

export function createPreviewPolicyRepository(db: Database, cipher: SecretCipher | undefined): PreviewPolicyRepository {
  const context = (projectId: string) => gitSecretContext("preview_policies", projectId, "basic_auth");
  const decrypt = (row: PolicyRow): StoredBasicAuth | undefined => {
    if (!row.basicAuth) return undefined;
    if (!cipher)
      throw new AcornError("UNSUPPORTED", "The preview basic auth needs an instance key (ACORN_SECRET_KEY_FILE)");
    return parseBasicAuth(cipher.decrypt(row.basicAuth, context(row.projectId)));
  };
  const toPolicy = (row: PolicyRow): PreviewPolicy => {
    const basicAuth = decrypt(row);
    return compact({
      projectId: row.projectId,
      enabled: row.enabled,
      templateEnvironmentId: opt(row.templateEnvironmentId),
      ttl: row.ttl,
      basicAuth: basicAuth ? { user: basicAuth.user } : undefined,
      requireCiPass: row.requireCiPass,
      maxConcurrent: row.maxConcurrent,
      updatedAt: row.updatedAt,
    });
  };
  const read = async (projectId: string) => {
    const [row] = await db.select().from(previewPolicies).where(eq(previewPolicies.projectId, projectId)).limit(1);
    return row;
  };
  return {
    async get(projectId) {
      const row = await read(projectId);
      if (row) return toPolicy(row);
      return {
        projectId,
        enabled: false,
        ttl: DEFAULT_PREVIEW_TTL,
        requireCiPass: true,
        maxConcurrent: DEFAULT_PREVIEW_MAX_CONCURRENT,
      };
    },
    async put(projectId, input) {
      const row = await guarded(
        {
          preview_policies_project_id_projects_id_fkey: ["PROJECT_NOT_FOUND", `Project ${projectId} not found`],
          preview_policies_template_environment_id_environments_id_fkey: [
            "ENVIRONMENT_NOT_FOUND",
            `Environment ${input.templateEnvironmentId} not found`,
          ],
          preview_policies_ttl_format: ["VALIDATION_ERROR", "The TTL must be a duration such as 168h"],
        },
        () =>
          db.transaction(async tx => {
            const [stored] = await tx
              .select()
              .from(previewPolicies)
              .where(eq(previewPolicies.projectId, projectId))
              .for("update");
            let basicAuth: string | null = null;
            if (input.basicAuth) {
              let password = input.basicAuth.password;
              if (password === undefined) {
                // The password is never returned: an absent one keeps the stored one of the same user.
                const previous = stored ? decrypt(stored) : undefined;
                if (previous?.user !== input.basicAuth.user)
                  throw new AcornError("VALIDATION_ERROR", "basicAuth.password is required for a new user");
                password = previous.password;
              }
              if (!cipher)
                throw new AcornError(
                  "UNSUPPORTED",
                  "The preview basic auth needs an instance key (ACORN_SECRET_KEY_FILE)"
                );
              basicAuth = cipher.encrypt(JSON.stringify({ user: input.basicAuth.user, password }), context(projectId));
            }
            const values = {
              enabled: input.enabled,
              templateEnvironmentId: input.templateEnvironmentId ?? null,
              ttl: input.ttl ?? DEFAULT_PREVIEW_TTL,
              basicAuth,
              requireCiPass: input.requireCiPass ?? true,
              maxConcurrent: input.maxConcurrent ?? DEFAULT_PREVIEW_MAX_CONCURRENT,
            };
            const [saved] = await tx
              .insert(previewPolicies)
              .values({ projectId, ...values })
              .onConflictDoUpdate({ target: previewPolicies.projectId, set: { ...values, updatedAt: sql`now()` } })
              .returning();
            return saved;
          })
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Preview policy upsert returned no row");
      return toPolicy(row);
    },
    async basicAuth(projectId) {
      const row = await read(projectId);
      return row ? (decrypt(row) ?? null) : null;
    },
  };
}

function toPendingTrigger(row: PendingRow): PendingTrigger {
  return compact({
    id: row.id,
    resourceId: row.resourceId,
    triggerId: opt(row.triggerId),
    environmentId: opt(row.environmentId),
    prNumber: opt(row.prNumber),
    commitSha: row.commitSha,
    ref: row.ref,
    reason: row.reason as PendingTriggerReason,
    waitingFor: row.waitingFor as PendingTriggerWait,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  });
}

export function createPendingTriggerRepository(db: Database): PendingTriggerRepository {
  return {
    async pullRequestDeployed(projectId, commitSha) {
      const [row] = await db
        .select({ id: deployments.id })
        .from(deployments)
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(
          and(
            eq(environments.projectId, projectId),
            eq(deployments.trigger, "pull_request"),
            sql`${deployments.sourceRef}->>'commitSha' = ${commitSha}`
          )
        )
        .limit(1);
      return row !== undefined;
    },
    async upsert(input) {
      const values = {
        triggerId: input.triggerId ?? null,
        environmentId: input.environmentId ?? null,
        prNumber: input.prNumber ?? null,
        commitSha: input.commitSha,
        reason: input.reason,
        waitingFor: input.waitingFor,
        expiresAt: input.expiresAt,
      };
      return guarded(
        {
          pending_triggers_resource_id_resources_id_fkey: [
            "RESOURCE_NOT_FOUND",
            `Resource ${input.resourceId} not found`,
          ],
          pending_triggers_trigger_id_deploy_triggers_id_fkey: ["NOT_FOUND", "The trigger no longer exists"],
          pending_triggers_environment_id_environments_id_fkey: [
            "ENVIRONMENT_NOT_FOUND",
            `Environment ${input.environmentId} not found`,
          ],
          pending_triggers_commit_format: ["VALIDATION_ERROR", "The commit must be a full SHA"],
        },
        () =>
          db.transaction(async tx => {
            const [previous] = await tx
              .select()
              .from(pendingTriggers)
              .where(and(eq(pendingTriggers.resourceId, input.resourceId), eq(pendingTriggers.ref, input.ref)))
              .for("update");
            // I35: a new push of the ref replaces what waited for the previous one, under a new id.
            const [row] = await tx
              .insert(pendingTriggers)
              .values({ id: Bun.randomUUIDv7(), resourceId: input.resourceId, ref: input.ref, ...values })
              .onConflictDoUpdate({
                target: [pendingTriggers.resourceId, pendingTriggers.ref],
                set: { ...values, id: sql`excluded.id`, createdAt: sql`now()` },
              })
              .returning();
            if (!row) throw new AcornError("INTERNAL_ERROR", "Pending trigger upsert returned no row");
            return { pending: toPendingTrigger(row), replaced: previous ? toPendingTrigger(previous) : null };
          })
      );
    },
    async findById(pendingTriggerId) {
      const [row] = await db.select().from(pendingTriggers).where(eq(pendingTriggers.id, pendingTriggerId)).limit(1);
      return row ? toPendingTrigger(row) : null;
    },
    async listByCommit(commitSha) {
      const rows = await db
        .select()
        .from(pendingTriggers)
        .where(eq(pendingTriggers.commitSha, commitSha))
        .orderBy(asc(pendingTriggers.createdAt), asc(pendingTriggers.id));
      return rows.map(toPendingTrigger);
    },
    async listWaiting(waitingFor, options) {
      const rows = await db
        .select()
        .from(pendingTriggers)
        .where(eq(pendingTriggers.waitingFor, waitingFor))
        .orderBy(asc(pendingTriggers.createdAt), asc(pendingTriggers.id))
        .limit(options?.limit ?? 500);
      return rows.map(toPendingTrigger);
    },
    async listPullRequests(projectId) {
      const rows = await db
        .select({ pending: pendingTriggers })
        .from(pendingTriggers)
        .innerJoin(resources, eq(resources.id, pendingTriggers.resourceId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(and(eq(environments.projectId, projectId), isNotNull(pendingTriggers.prNumber)))
        .orderBy(asc(pendingTriggers.prNumber), asc(pendingTriggers.createdAt));
      return rows.map(row => toPendingTrigger(row.pending));
    },
    async take(pendingTriggerId) {
      const [row] = await db.delete(pendingTriggers).where(eq(pendingTriggers.id, pendingTriggerId)).returning();
      return row ? toPendingTrigger(row) : null;
    },
    async takeExpired(now) {
      const rows = await db
        .delete(pendingTriggers)
        .where(lte(pendingTriggers.expiresAt, now ?? sql`now()`))
        .returning();
      return rows.map(toPendingTrigger).toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
  };
}

function toExternalDeployment(row: ExternalRow): ExternalDeployment {
  return {
    deploymentId: row.deploymentId,
    provider: row.provider as GitProviderKind,
    externalId: row.externalId,
    environmentName: row.environmentName,
    lastState: row.lastState as ExternalDeploymentState,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createExternalDeploymentRepository(db: Database): ExternalDeploymentRepository {
  return {
    async linkForDeployment(deploymentId) {
      const [row] = await db
        .select({ link: repositoryLinks })
        .from(deployments)
        .innerJoin(repositoryLinks, eq(repositoryLinks.resourceId, deployments.resourceId))
        .where(eq(deployments.id, deploymentId))
        .limit(1);
      return row ? toRepositoryLink(row.link) : null;
    },
    async find(deploymentId, provider) {
      const [row] = await db
        .select()
        .from(externalDeployments)
        .where(and(eq(externalDeployments.deploymentId, deploymentId), eq(externalDeployments.provider, provider)))
        .limit(1);
      return row ? toExternalDeployment(row) : null;
    },
    async save(record) {
      const values = {
        externalId: record.externalId,
        environmentName: record.environmentName,
        lastState: record.lastState,
      };
      const [row] = await guarded(
        {
          external_deployments_deployment_id_deployments_id_fkey: [
            "DEPLOYMENT_NOT_FOUND",
            `Deployment ${record.deploymentId} not found`,
          ],
        },
        () =>
          db
            .insert(externalDeployments)
            .values({ deploymentId: record.deploymentId, provider: record.provider, ...values })
            .onConflictDoUpdate({
              target: [externalDeployments.deploymentId, externalDeployments.provider],
              set: { ...values, updatedAt: sql`now()` },
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "External deployment upsert returned no row");
      return toExternalDeployment(row);
    },
    async listByEnvironment(environmentId, provider) {
      const rows = await db
        .select({ external: externalDeployments })
        .from(externalDeployments)
        .innerJoin(deployments, eq(deployments.id, externalDeployments.deploymentId))
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .where(and(eq(resources.environmentId, environmentId), eq(externalDeployments.provider, provider)))
        .orderBy(asc(externalDeployments.createdAt));
      return rows.map(row => toExternalDeployment(row.external));
    },
  };
}
