import {
  AcornError,
  GitRepositorySchema,
  validateTriggerPattern,
  type DeployTrigger,
  type GitAccountType,
  type GitApp,
  type GitInstallation,
  type GitProviderKind,
  type GitRepository,
  type ProjectGitInstallation,
  type RepositoryLink,
  type TriggerKind,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { Type } from "typebox";
import type { Database } from "../client";
import { fromJsonb, toJsonb } from "../json";
import { deployTriggers, gitApps, gitInstallations, projectGitInstallations, repositoryLinks } from "../schema";
import type { SecretCipher } from "./cipher";
import {
  gitSecretContext,
  type DeployTriggerRepository,
  type GitAppRepository,
  type GitInstallationRepository,
  type ProjectInstallationRepository,
  type RepositoryLinkRepository,
} from "./git";
import { compact, guarded, opt } from "./support";

// The App of the instance, its installations, the repository of each resource and the deploy
// triggers (spec M3 2). The App secrets are encrypted here and only `credentials` decrypts them.

type GitAppRow = typeof gitApps.$inferSelect;
type InstallationRow = typeof gitInstallations.$inferSelect;
type LinkRow = typeof repositoryLinks.$inferSelect;
type TriggerRow = typeof deployTriggers.$inferSelect;

const RepositoriesSchema = Type.Array(GitRepositorySchema);
const NO_KEY = "The Git integration needs an instance key (ACORN_SECRET_KEY_FILE)";

function requireCipher(cipher: SecretCipher | undefined): SecretCipher {
  if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
  return cipher;
}

function toGitApp(row: GitAppRow): GitApp {
  return compact({
    id: row.id,
    provider: row.provider as GitProviderKind,
    appId: row.appId,
    slug: row.slug,
    htmlUrl: row.htmlUrl,
    clientId: row.clientId,
    ownerLogin: opt(row.ownerLogin),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toInstallation(row: InstallationRow): GitInstallation {
  return compact({
    id: row.id,
    gitAppId: row.gitAppId,
    installationId: row.installationId,
    accountLogin: row.accountLogin,
    accountType: row.accountType as GitAccountType,
    suspendedAt: opt(row.suspendedAt),
    repositories:
      fromJsonb(RepositoriesSchema, row.repositories, {
        table: "git_installations",
        column: "repositories",
        id: row.id,
      }) ?? [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toRepositoryLink(row: LinkRow): RepositoryLink {
  return compact({
    id: row.id,
    resourceId: row.resourceId,
    installationId: row.installationId,
    owner: row.owner,
    repo: row.repo,
    repoId: row.repoId,
    defaultBranch: row.defaultBranch,
    path: opt(row.path),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toDeployTrigger(row: TriggerRow): DeployTrigger {
  return {
    id: row.id,
    resourceId: row.resourceId,
    kind: row.kind as TriggerKind,
    pattern: row.pattern,
    environmentId: row.environmentId,
    requireCiPass: row.requireCiPass,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createGitAppRepository(db: Database, cipher: SecretCipher | undefined): GitAppRepository {
  return {
    async save(input) {
      const key = requireCipher(cipher);
      const id = Bun.randomUUIDv7();
      const encrypt = (value: string, column: "private_key" | "webhook_secret" | "client_secret") =>
        key.encrypt(value, gitSecretContext("git_apps", id, column));
      const row = await db.transaction(async tx => {
        // One App per provider (M3-A): a new one replaces it, its installations and links cascade.
        await tx.delete(gitApps).where(eq(gitApps.provider, input.provider));
        const [inserted] = await tx
          .insert(gitApps)
          .values({
            id,
            provider: input.provider,
            appId: input.appId,
            slug: input.slug,
            htmlUrl: input.htmlUrl,
            clientId: input.clientId,
            ownerLogin: input.ownerLogin ?? null,
            privateKey: encrypt(input.privateKeyPem, "private_key"),
            webhookSecret: encrypt(input.webhookSecret, "webhook_secret"),
            clientSecret: encrypt(input.clientSecret, "client_secret"),
          })
          .returning();
        return inserted;
      });
      if (!row) throw new AcornError("INTERNAL_ERROR", "Git App insert returned no row");
      return toGitApp(row);
    },
    async get(provider) {
      const [row] = await db.select().from(gitApps).where(eq(gitApps.provider, provider)).limit(1);
      return row ? toGitApp(row) : null;
    },
    async credentials(provider) {
      const [row] = await db.select().from(gitApps).where(eq(gitApps.provider, provider)).limit(1);
      if (!row) return null;
      const key = requireCipher(cipher);
      const decrypt = (value: string, column: "private_key" | "webhook_secret" | "client_secret") =>
        key.decrypt(value, gitSecretContext("git_apps", row.id, column));
      return {
        appId: row.appId,
        clientId: row.clientId,
        privateKeyPem: decrypt(row.privateKey, "private_key"),
        webhookSecret: decrypt(row.webhookSecret, "webhook_secret"),
        clientSecret: decrypt(row.clientSecret, "client_secret"),
      };
    },
    async remove(provider) {
      const rows = await db.delete(gitApps).where(eq(gitApps.provider, provider)).returning({ id: gitApps.id });
      return rows.length > 0;
    },
  };
}

const sameRepository = (left: GitRepository, right: GitRepository) => left.repoId === right.repoId;

export function createGitInstallationRepository(db: Database): GitInstallationRepository {
  const byInstallation = async (installationId: number) => {
    const [row] = await db
      .select()
      .from(gitInstallations)
      .where(eq(gitInstallations.installationId, installationId))
      .limit(1);
    return row ? toInstallation(row) : null;
  };
  return {
    async upsert(input) {
      const repositories =
        input.repositories === undefined ? undefined : toJsonb(RepositoriesSchema, input.repositories, "repositories");
      const [row] = await guarded(
        { git_installations_git_app_id_git_apps_id_fkey: ["GIT_APP_NOT_CONFIGURED", "The Git App is not configured"] },
        () =>
          db
            .insert(gitInstallations)
            .values({
              id: Bun.randomUUIDv7(),
              gitAppId: input.gitAppId,
              installationId: input.installationId,
              accountLogin: input.accountLogin,
              accountType: input.accountType,
              suspendedAt: input.suspendedAt ?? null,
              ...(repositories ? { repositories } : {}),
            })
            .onConflictDoUpdate({
              target: gitInstallations.installationId,
              set: {
                gitAppId: input.gitAppId,
                accountLogin: input.accountLogin,
                accountType: input.accountType,
                ...(input.suspendedAt !== undefined ? { suspendedAt: input.suspendedAt } : {}),
                ...(repositories ? { repositories } : {}),
                updatedAt: sql`now()`,
              },
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Installation upsert returned no row");
      return toInstallation(row);
    },
    async list() {
      const rows = await db
        .select()
        .from(gitInstallations)
        .orderBy(asc(gitInstallations.accountLogin), asc(gitInstallations.installationId));
      return rows.map(toInstallation);
    },
    findByInstallationId: byInstallation,
    async findByRepository(owner, repo) {
      const rows = await db
        .select()
        .from(gitInstallations)
        .where(
          sql`exists (select 1 from jsonb_array_elements(${gitInstallations.repositories}) as cached
            where lower(cached ->> 'owner') = lower(${owner}) and lower(cached ->> 'repo') = lower(${repo}))`
        )
        .orderBy(asc(gitInstallations.installationId));
      return rows.map(toInstallation);
    },
    async updateRepositories(installationId, change) {
      const added = toJsonb(RepositoriesSchema, change.added ?? [], "repositories");
      const removed = new Set(change.removed ?? []);
      const row = await db.transaction(async tx => {
        const [current] = await tx
          .select()
          .from(gitInstallations)
          .where(eq(gitInstallations.installationId, installationId))
          .for("update");
        if (!current) return undefined;
        const cached = toInstallation(current).repositories.filter(
          entry => !removed.has(entry.repoId) && !added.some(next => sameRepository(next, entry))
        );
        const repositories = [...cached, ...added].toSorted((a, b) => a.fullName.localeCompare(b.fullName));
        const [updated] = await tx
          .update(gitInstallations)
          .set({ repositories, updatedAt: sql`now()` })
          .where(eq(gitInstallations.id, current.id))
          .returning();
        return updated;
      });
      return row ? toInstallation(row) : null;
    },
    async setSuspended(installationId, suspendedAt) {
      const [row] = await db
        .update(gitInstallations)
        .set({ suspendedAt, updatedAt: sql`now()` })
        .where(eq(gitInstallations.installationId, installationId))
        .returning();
      return row ? toInstallation(row) : null;
    },
    async remove(installationId) {
      const rows = await db
        .delete(gitInstallations)
        .where(eq(gitInstallations.installationId, installationId))
        .returning({ id: gitInstallations.id });
      return rows.length > 0;
    },
  };
}

interface ProjectInstallationRow {
  projectId: string;
  installationId: number;
  accountLogin: string;
  accountType: string;
  suspendedAt: Date | null;
  createdAt: Date;
}

/** Lot J7 (M13): the installations a project may link repositories from, with their account. */
export function createProjectInstallationRepository(db: Database): ProjectInstallationRepository {
  const select = () =>
    db
      .select({
        projectId: projectGitInstallations.projectId,
        installationId: projectGitInstallations.installationId,
        accountLogin: gitInstallations.accountLogin,
        accountType: gitInstallations.accountType,
        suspendedAt: gitInstallations.suspendedAt,
        createdAt: projectGitInstallations.createdAt,
      })
      .from(projectGitInstallations)
      .innerJoin(gitInstallations, eq(gitInstallations.installationId, projectGitInstallations.installationId));
  const view = (row: ProjectInstallationRow): ProjectGitInstallation =>
    compact({
      projectId: row.projectId,
      installationId: row.installationId,
      accountLogin: row.accountLogin,
      accountType: row.accountType as GitAccountType,
      suspendedAt: opt(row.suspendedAt),
      createdAt: row.createdAt,
    });
  const one = (projectId: string, installationId: number) =>
    and(eq(projectGitInstallations.projectId, projectId), eq(projectGitInstallations.installationId, installationId));
  return {
    async list(projectId) {
      const rows = await select()
        .where(eq(projectGitInstallations.projectId, projectId))
        .orderBy(asc(gitInstallations.accountLogin), asc(projectGitInstallations.installationId));
      return rows.map(view);
    },
    async allow(projectId, installationId) {
      await guarded(
        {
          project_git_installations_project_id_projects_id_fkey: ["NOT_FOUND", `Project ${projectId} not found`],
          project_git_installations_installation_fkey: ["NOT_FOUND", `Installation ${installationId} not found`],
        },
        () => db.insert(projectGitInstallations).values({ projectId, installationId }).onConflictDoNothing().execute()
      );
      const [row] = await select().where(one(projectId, installationId)).limit(1);
      if (!row) throw new AcornError("INTERNAL_ERROR", "The allowed installation was not found");
      return view(row);
    },
    async deny(projectId, installationId) {
      const rows = await db
        .delete(projectGitInstallations)
        .where(one(projectId, installationId))
        .returning({ projectId: projectGitInstallations.projectId });
      return rows.length > 0;
    },
    async isAllowed(projectId, installationId) {
      const [row] = await db
        .select({ projectId: projectGitInstallations.projectId })
        .from(projectGitInstallations)
        .where(one(projectId, installationId))
        .limit(1);
      return row !== undefined;
    },
  };
}

export function createRepositoryLinkRepository(db: Database): RepositoryLinkRepository {
  const one = async (condition: ReturnType<typeof eq>) => {
    const [row] = await db.select().from(repositoryLinks).where(condition).limit(1);
    return row ? toRepositoryLink(row) : null;
  };
  return {
    async put(resourceId, input) {
      const values = {
        installationId: input.installationId,
        owner: input.owner,
        repo: input.repo,
        repoId: input.repoId,
        defaultBranch: input.defaultBranch,
        path: input.path ?? null,
      };
      const [row] = await guarded(
        {
          repository_links_resource_id_resources_id_fkey: ["RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`],
          repository_links_installation_fkey: [
            "REPOSITORY_NOT_ACCESSIBLE",
            `The installation ${input.installationId} is not known to the instance`,
          ],
        },
        () =>
          db
            .insert(repositoryLinks)
            .values({ id: Bun.randomUUIDv7(), resourceId, ...values })
            // I30: the link of the resource is replaced; its id stays, so the GitSource keeps naming it.
            .onConflictDoUpdate({ target: repositoryLinks.resourceId, set: { ...values, updatedAt: sql`now()` } })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Repository link upsert returned no row");
      return toRepositoryLink(row);
    },
    findById: linkId => one(eq(repositoryLinks.id, linkId)),
    findByResource: resourceId => one(eq(repositoryLinks.resourceId, resourceId)),
    async listByRepoId(repoId) {
      const rows = await db
        .select()
        .from(repositoryLinks)
        .where(eq(repositoryLinks.repoId, repoId))
        .orderBy(asc(repositoryLinks.createdAt), asc(repositoryLinks.id));
      return rows.map(toRepositoryLink);
    },
    async renameRepository(repoId, name) {
      const rows = await db
        .update(repositoryLinks)
        .set({ owner: name.owner, repo: name.repo, updatedAt: sql`now()` })
        .where(
          and(
            eq(repositoryLinks.repoId, repoId),
            sql`(${repositoryLinks.owner} <> ${name.owner} or ${repositoryLinks.repo} <> ${name.repo})`
          )
        )
        .returning({ id: repositoryLinks.id });
      return rows.length;
    },
    async remove(resourceId) {
      const rows = await db
        .delete(repositoryLinks)
        .where(eq(repositoryLinks.resourceId, resourceId))
        .returning({ id: repositoryLinks.id });
      return rows.length > 0;
    },
  };
}

function checkPattern(pattern: string): void {
  const [problem] = validateTriggerPattern(pattern);
  if (problem) throw new AcornError("TRIGGER_PATTERN_INVALID", problem.message, { path: problem.path });
}

const TRIGGER_TAKEN = "deploy_triggers_resource_pattern_key";
const triggerTaken = (pattern: string): ["CONFIG_CONFLICT", string] => [
  "CONFIG_CONFLICT",
  `The resource already has a trigger on "${pattern}"`,
];

export function createDeployTriggerRepository(db: Database): DeployTriggerRepository {
  return {
    async create(resourceId, input) {
      checkPattern(input.pattern);
      const [row] = await guarded(
        {
          [TRIGGER_TAKEN]: triggerTaken(input.pattern),
          deploy_triggers_resource_id_resources_id_fkey: ["RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`],
          deploy_triggers_environment_id_environments_id_fkey: [
            "ENVIRONMENT_NOT_FOUND",
            `Environment ${input.environmentId} not found`,
          ],
        },
        () =>
          db
            .insert(deployTriggers)
            .values({
              id: Bun.randomUUIDv7(),
              resourceId,
              kind: input.kind,
              pattern: input.pattern,
              environmentId: input.environmentId,
              requireCiPass: input.requireCiPass ?? true,
              enabled: input.enabled ?? true,
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Trigger insert returned no row");
      return toDeployTrigger(row);
    },
    async listByResource(resourceId) {
      const rows = await db
        .select()
        .from(deployTriggers)
        .where(eq(deployTriggers.resourceId, resourceId))
        .orderBy(asc(deployTriggers.createdAt), asc(deployTriggers.id));
      return rows.map(toDeployTrigger);
    },
    async findById(triggerId) {
      const [row] = await db.select().from(deployTriggers).where(eq(deployTriggers.id, triggerId)).limit(1);
      return row ? toDeployTrigger(row) : null;
    },
    async update(triggerId, input) {
      if (input.pattern !== undefined) checkPattern(input.pattern);
      const [row] = await guarded({ [TRIGGER_TAKEN]: triggerTaken(input.pattern ?? "") }, () =>
        db
          .update(deployTriggers)
          .set({
            ...(input.pattern !== undefined ? { pattern: input.pattern } : {}),
            ...(input.requireCiPass !== undefined ? { requireCiPass: input.requireCiPass } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            updatedAt: sql`now()`,
          })
          .where(eq(deployTriggers.id, triggerId))
          .returning()
      );
      return row ? toDeployTrigger(row) : null;
    },
    async remove(triggerId) {
      const rows = await db
        .delete(deployTriggers)
        .where(eq(deployTriggers.id, triggerId))
        .returning({ id: deployTriggers.id });
      return rows.length > 0;
    },
    async listForRepository(repoId, kind) {
      const rows = await db
        .select({ trigger: deployTriggers, link: repositoryLinks })
        .from(deployTriggers)
        .innerJoin(repositoryLinks, eq(repositoryLinks.resourceId, deployTriggers.resourceId))
        .where(and(eq(repositoryLinks.repoId, repoId), eq(deployTriggers.kind, kind), eq(deployTriggers.enabled, true)))
        .orderBy(asc(deployTriggers.createdAt), asc(deployTriggers.id));
      return rows.map(row => ({ trigger: toDeployTrigger(row.trigger), link: toRepositoryLink(row.link) }));
    },
  };
}
