import {
  AcornError,
  DEFAULT_ENVIRONMENT,
  DEFAULT_INSTANCE_AUTH_SETTINGS,
  InstanceAuthSettingsSchema,
  UpdateInstanceAuthSettingsSchema,
  DEFAULT_INSTANCE_DEFAULTS,
  EnvironmentDefaultsSchema,
  IN_FLIGHT_STATUSES,
  LOCAL_SERVER_ID,
  GitSourceSchema,
  InstanceDefaultsSchema,
  PreviewInfoSchema,
  ProjectDefaultsSchema,
  ProjectTagsSchema,
  type Environment,
  type EnvironmentKind,
  type InstanceSettingsView,
  type LifecycleStatus,
  type NetworkScope,
  type Project,
  type ProjectDefaults,
  platformHostname,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import type { Database } from "../client";
import { fromJsonb, toJsonb } from "../json";
import {
  deployments,
  domainAttachments,
  environments,
  instanceSettings,
  projects,
  resources,
  servers,
} from "../schema";
import type { EnvironmentRepository, InstanceSettingsRepository, ProjectRepository } from "./catalog";
import { compact, guarded, opt, type Executor } from "./support";

type InstanceRow = typeof instanceSettings.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type EnvironmentRow = typeof environments.$inferSelect;

function toInstance(row: InstanceRow): InstanceSettingsView {
  const defaults = fromJsonb(InstanceDefaultsSchema, row.defaults, {
    table: "instance_settings",
    column: "defaults",
    id: row.instanceId,
  });
  return compact({
    instanceId: row.instanceId,
    baseDomain: row.baseDomain,
    previewDomain: opt(row.previewDomain),
    defaults: defaults ?? DEFAULT_INSTANCE_DEFAULTS,
    auth:
      fromJsonb(InstanceAuthSettingsSchema, row.auth, {
        table: "instance_settings",
        column: "auth",
        id: row.instanceId,
      }) ?? DEFAULT_INSTANCE_AUTH_SETTINGS,
    updatedAt: row.updatedAt,
  });
}

export function toProject(row: ProjectRow): Project {
  const at = (column: string) => ({ table: "projects", column, id: row.id });
  return compact({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: opt(row.description),
    status: row.status as LifecycleStatus,
    defaults: fromJsonb(ProjectDefaultsSchema, row.defaults, at("defaults")) ?? {},
    source: fromJsonb(GitSourceSchema, row.source, at("source")),
    orgId: row.orgId,
    tags: row.tags.length > 0 ? row.tags : undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toEnvironment(row: EnvironmentRow): Environment {
  const at = (column: string) => ({ table: "environments", column, id: row.id });
  return compact({
    id: row.id,
    projectId: row.projectId,
    slug: row.slug,
    name: row.name,
    kind: row.kind as EnvironmentKind,
    status: row.status as LifecycleStatus,
    defaults: fromJsonb(EnvironmentDefaultsSchema, row.defaults, at("defaults")) ?? {},
    preview: fromJsonb(PreviewInfoSchema, row.preview, at("preview")),
    expiresAt: opt(row.expiresAt),
    serverId: row.serverId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

// I21 (spec M2 2.3): a project in `project` network scope shares one Docker network between its
// environments, which only exists on one node. Checks run in the transaction that changes the
// scope or the server, with the project row locked, so two requests cannot split a project.

const SPANS_SERVERS = "A project in network scope `project` must keep all its environments on one server (I21)";

async function instanceDefaultsOf(tx: Executor) {
  const [row] = await tx.select().from(instanceSettings).where(eq(instanceSettings.id, 1)).limit(1);
  return row ? toInstance(row).defaults : DEFAULT_INSTANCE_DEFAULTS;
}

/** The project's own scope, else the instance one. */
async function networkScopeOf(tx: Executor, defaults: ProjectDefaults): Promise<NetworkScope> {
  return defaults.network?.scope ?? (await instanceDefaultsOf(tx)).network.scope;
}

async function lockProject(tx: Executor, projectId: string) {
  const [row] = await tx.select().from(projects).where(eq(projects.id, projectId)).for("update");
  return row ? toProject(row) : null;
}

/** Servers the project's environments use, except `environmentId`'s. */
async function serversOfProject(tx: Executor, projectId: string, except?: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ serverId: environments.serverId })
    .from(environments)
    .where(and(eq(environments.projectId, projectId), except ? ne(environments.id, except) : undefined));
  return rows.map(row => row.serverId);
}

/** I21 for a project whose environments would use `serverId` (plus those it has, except `except`). */
async function ensureOneServer(tx: Executor, project: Project, serverId: string, except?: string): Promise<void> {
  if ((await networkScopeOf(tx, project.defaults)) !== "project") return;
  const others = await serversOfProject(tx, project.id, except);
  if (others.some(other => other !== serverId)) throw new AcornError("NETWORK_SCOPE_SPANS_SERVERS", SPANS_SERVERS);
}

const SERVER_FK = "environments_server_id_servers_id_fkey";

export function createInstanceRepository(db: Database): InstanceSettingsRepository {
  const read = async () => {
    const [row] = await db.select().from(instanceSettings).where(eq(instanceSettings.id, 1)).limit(1);
    return row;
  };
  return {
    async ensure({ baseDomain }) {
      // The singleton check and the primary key make concurrent first starts converge on one row.
      await db
        .insert(instanceSettings)
        .values({ id: 1, instanceId: Bun.randomUUIDv7(), baseDomain, defaults: DEFAULT_INSTANCE_DEFAULTS })
        .onConflictDoNothing();
      const row = await read();
      if (!row) throw new AcornError("INTERNAL_ERROR", "The instance settings row is missing");
      return toInstance(row);
    },
    async get() {
      const row = await read();
      return row ? toInstance(row) : null;
    },
    async update(input) {
      // `auth` is patched field by field in one statement: the stored rules not given stay.
      const auth =
        input.auth === undefined
          ? undefined
          : // A text parameter: postgres.js would encode a jsonb-typed string parameter a second time.
            sql`${instanceSettings.auth} || ${JSON.stringify(toJsonb(UpdateInstanceAuthSettingsSchema, input.auth, "auth"))}::text::jsonb`;
      if (input.defaults?.network.scope === "project") {
        // Projects without their own scope inherit this one: none may span servers (I21).
        const [spanning] = await db
          .select({ projectId: environments.projectId })
          .from(environments)
          .innerJoin(projects, eq(projects.id, environments.projectId))
          .where(sql`${projects.defaults} -> 'network' ->> 'scope' is null`)
          .groupBy(environments.projectId)
          .having(sql`count(distinct ${environments.serverId}) > 1`)
          .limit(1);
        if (spanning) throw new AcornError("NETWORK_SCOPE_SPANS_SERVERS", SPANS_SERVERS);
      }
      const [row] = await db
        .update(instanceSettings)
        .set({
          ...(input.baseDomain !== undefined ? { baseDomain: input.baseDomain } : {}),
          ...(input.previewDomain !== undefined ? { previewDomain: input.previewDomain } : {}),
          ...(input.defaults !== undefined
            ? { defaults: toJsonb(InstanceDefaultsSchema, input.defaults, "defaults") }
            : {}),
          ...(auth !== undefined ? { auth } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(instanceSettings.id, 1))
        .returning();
      if (!row) throw new AcornError("INTERNAL_ERROR", "The instance settings row is missing");
      return toInstance(row);
    },
  };
}

export function createProjectRepository(db: Database): ProjectRepository {
  return {
    async create(input) {
      const defaults = toJsonb(ProjectDefaultsSchema, input.defaults ?? {}, "defaults");
      const source = input.source ? toJsonb(GitSourceSchema, input.source, "source") : null;
      return guarded({ projects_slug_key: ["SLUG_TAKEN", `The project slug "${input.slug}" is already used`] }, () =>
        db.transaction(async tx => {
          const [project] = await tx
            .insert(projects)
            .values({
              id: Bun.randomUUIDv7(),
              slug: input.slug,
              name: input.name,
              description: input.description ?? null,
              defaults,
              source,
            })
            .returning();
          if (!project) throw new AcornError("INTERNAL_ERROR", "Project insert returned no row");
          // I2: a project always has its permanent production environment.
          const [environment] = await tx
            .insert(environments)
            .values({
              id: Bun.randomUUIDv7(),
              projectId: project.id,
              slug: DEFAULT_ENVIRONMENT.slug,
              name: DEFAULT_ENVIRONMENT.name,
              kind: DEFAULT_ENVIRONMENT.kind,
            })
            .returning();
          if (!environment) throw new AcornError("INTERNAL_ERROR", "Environment insert returned no row");
          return { project: toProject(project), environment: toEnvironment(environment) };
        })
      );
    },
    async list() {
      const rows = await db.select().from(projects).orderBy(asc(projects.slug));
      return rows.map(toProject);
    },
    async findById(projectId) {
      const [row] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      return row ? toProject(row) : null;
    },
    async update(projectId, input) {
      return db.transaction(async tx => {
        if (input.defaults !== undefined) {
          const current = await lockProject(tx, projectId);
          if (!current) return null;
          // The new defaults replace the old ones: I21 holds for the scope they give.
          if ((await networkScopeOf(tx, input.defaults)) === "project") {
            const used = await serversOfProject(tx, projectId);
            if (used.length > 1) throw new AcornError("NETWORK_SCOPE_SPANS_SERVERS", SPANS_SERVERS);
          }
        }
        const [row] = await tx
          .update(projects)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.defaults !== undefined
              ? { defaults: toJsonb(ProjectDefaultsSchema, input.defaults, "defaults") }
              : {}),
            ...(input.source !== undefined ? { source: toJsonb(GitSourceSchema, input.source, "source") } : {}),
            ...(input.tags !== undefined ? { tags: toJsonb(ProjectTagsSchema, input.tags, "tags") } : {}),
            updatedAt: sql`now()`,
          })
          .where(eq(projects.id, projectId))
          .returning();
        return row ? toProject(row) : null;
      });
    },
    async markDeleting(projectId) {
      const [row] = await db
        .update(projects)
        .set({ status: "deleting", updatedAt: sql`now()` })
        .where(eq(projects.id, projectId))
        .returning();
      return row ? toProject(row) : null;
    },
    async remove(projectId) {
      const rows = await guarded(
        {
          environments_project_id_projects_id_fkey: [
            "CONFIG_CONFLICT",
            "The project still has environments: delete them first",
          ],
        },
        () => db.delete(projects).where(eq(projects.id, projectId)).returning({ id: projects.id })
      );
      return rows.length > 0;
    },
  };
}

export function createEnvironmentRepository(db: Database): EnvironmentRepository {
  return {
    async create(projectId, input) {
      const defaults = toJsonb(EnvironmentDefaultsSchema, input.defaults ?? {}, "defaults");
      const serverId = input.serverId ?? LOCAL_SERVER_ID;
      const row = await guarded(
        {
          environments_project_slug_key: ["SLUG_TAKEN", `The environment slug "${input.slug}" is already used`],
          environments_project_id_projects_id_fkey: ["PROJECT_NOT_FOUND", `Project ${projectId} not found`],
          [SERVER_FK]: ["SERVER_NOT_FOUND", `Server ${serverId} not found`],
        },
        () =>
          db.transaction(async tx => {
            const project = await lockProject(tx, projectId);
            if (!project) throw new AcornError("PROJECT_NOT_FOUND", `Project ${projectId} not found`);
            await ensureOneServer(tx, project, serverId);
            const [inserted] = await tx
              .insert(environments)
              .values({
                id: Bun.randomUUIDv7(),
                projectId,
                slug: input.slug,
                name: input.name,
                kind: "permanent",
                defaults,
                serverId,
              })
              .returning();
            return inserted;
          })
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Environment insert returned no row");
      return toEnvironment(row);
    },
    async listByProject(projectId) {
      const rows = await db
        .select()
        .from(environments)
        .where(eq(environments.projectId, projectId))
        .orderBy(asc(environments.createdAt), asc(environments.id));
      return rows.map(toEnvironment);
    },
    async listByServer(serverId) {
      const rows = await db
        .select()
        .from(environments)
        .where(eq(environments.serverId, serverId))
        .orderBy(asc(environments.projectId), asc(environments.createdAt), asc(environments.id));
      return rows.map(toEnvironment);
    },
    async findById(environmentId) {
      const [row] = await db.select().from(environments).where(eq(environments.id, environmentId)).limit(1);
      return row ? toEnvironment(row) : null;
    },
    async update(environmentId, input) {
      const [row] = await db
        .update(environments)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.defaults !== undefined
            ? { defaults: toJsonb(EnvironmentDefaultsSchema, input.defaults, "defaults") }
            : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(environments.id, environmentId))
        .returning();
      return row ? toEnvironment(row) : null;
    },
    async markDeleting(environmentId) {
      const [row] = await db
        .update(environments)
        .set({ status: "deleting", updatedAt: sql`now()` })
        .where(eq(environments.id, environmentId))
        .returning();
      return row ? toEnvironment(row) : null;
    },
    async remove(environmentId) {
      const rows = await guarded(
        {
          resources_environment_id_environments_id_fkey: [
            "CONFIG_CONFLICT",
            "The environment still has resources: delete them first",
          ],
        },
        () => db.delete(environments).where(eq(environments.id, environmentId)).returning({ id: environments.id })
      );
      return rows.length > 0;
    },
    async findBySlug(projectId, slug) {
      const [row] = await db
        .select()
        .from(environments)
        .where(and(eq(environments.projectId, projectId), eq(environments.slug, slug)))
        .limit(1);
      return row ? toEnvironment(row) : null;
    },
    async createPreview(projectId, input) {
      const defaults = toJsonb(EnvironmentDefaultsSchema, input.defaults ?? {}, "defaults");
      const preview = toJsonb(PreviewInfoSchema, input.preview, "preview");
      const row = await guarded(
        {
          environments_project_slug_key: ["SLUG_TAKEN", `The environment slug "${input.slug}" is already used`],
          environments_project_id_projects_id_fkey: ["PROJECT_NOT_FOUND", `Project ${projectId} not found`],
          [SERVER_FK]: ["SERVER_NOT_FOUND", `Server ${input.serverId} not found`],
        },
        () =>
          db.transaction(async tx => {
            // Under the project lock, two pull requests opened together cannot both take the last slot.
            const project = await lockProject(tx, projectId);
            if (!project) throw new AcornError("PROJECT_NOT_FOUND", `Project ${projectId} not found`);
            const [count] = await tx
              .select({ previews: sql<number>`count(*)::int` })
              .from(environments)
              .where(and(eq(environments.projectId, projectId), eq(environments.kind, "preview")));
            if ((count?.previews ?? 0) >= input.maxConcurrent)
              throw new AcornError(
                "PREVIEW_LIMIT_REACHED",
                `The project already has ${input.maxConcurrent} preview environments`
              );
            await ensureOneServer(tx, project, input.serverId);
            const [inserted] = await tx
              .insert(environments)
              .values({
                id: Bun.randomUUIDv7(),
                projectId,
                slug: input.slug,
                name: input.name,
                kind: "preview",
                defaults,
                preview,
                expiresAt: input.expiresAt,
                serverId: input.serverId,
              })
              .returning();
            return inserted;
          })
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Environment insert returned no row");
      return toEnvironment(row);
    },
    async touchPreview(environmentId, input) {
      const [row] = await db
        .update(environments)
        .set({
          preview: toJsonb(PreviewInfoSchema, input.preview, "preview"),
          expiresAt: input.expiresAt,
          updatedAt: sql`now()`,
        })
        .where(and(eq(environments.id, environmentId), eq(environments.kind, "preview")))
        .returning();
      return row ? toEnvironment(row) : null;
    },
    async listPreviews(projectId) {
      const rows = await db
        .select()
        .from(environments)
        .where(and(eq(environments.projectId, projectId), eq(environments.kind, "preview")))
        .orderBy(asc(environments.createdAt), asc(environments.id));
      return rows.map(toEnvironment);
    },
    async listExpiredPreviews(now) {
      const rows = await db
        .select()
        .from(environments)
        .where(
          and(
            eq(environments.kind, "preview"),
            eq(environments.status, "active"),
            lte(environments.expiresAt, now ?? sql`now()`)
          )
        )
        .orderBy(asc(environments.expiresAt), asc(environments.id));
      return rows.map(toEnvironment);
    },
    async assignServer(environmentId, serverId) {
      return guarded(
        {
          [SERVER_FK]: ["SERVER_NOT_FOUND", `Server ${serverId} not found`],
          domain_attachments_host_key: ["DOMAIN_TAKEN", "A platform hostname of the new server is already attached"],
        },
        () =>
          db.transaction(async tx => {
            const [current] = await tx.select().from(environments).where(eq(environments.id, environmentId)).limit(1);
            if (!current) return null;
            // Project first, then the environment: the order every I21 check takes.
            const project = await lockProject(tx, current.projectId);
            const [row] = await tx.select().from(environments).where(eq(environments.id, environmentId)).for("update");
            if (!project || !row) return null;
            if (row.serverId === serverId) return toEnvironment(row);
            const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
            if (!server || server.status === "removing")
              throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);

            // I20: what runs or is about to run stays on the server it was sent to.
            const [busy] = await tx
              .select({ id: deployments.id })
              .from(deployments)
              .innerJoin(resources, eq(resources.id, deployments.resourceId))
              .where(
                and(
                  eq(resources.environmentId, environmentId),
                  inArray(deployments.status, ["active", "queued", ...IN_FLIGHT_STATUSES])
                )
              )
              .limit(1);
            if (busy)
              throw new AcornError(
                "ENVIRONMENT_HAS_DEPLOYMENTS",
                "The environment has active or running deployments: stop or delete them before moving it (I20)"
              );
            await ensureOneServer(tx, project, serverId, environmentId);

            const [moved] = await tx
              .update(environments)
              .set({ serverId, updatedAt: sql`now()` })
              .where(eq(environments.id, environmentId))
              .returning();
            if (!moved) return null;
            await renamePlatformDomains(tx, {
              environmentId,
              environmentSlug: row.slug,
              projectSlug: project.slug,
              baseDomain: server.baseDomain,
            });
            return toEnvironment(moved);
          })
      );
    },
  };
}

/**
 * M2-F: platform hostnames use the base domain of the environment's server. Moving an environment
 * renames the platform domain of each of its resources, and the redirects that point to it.
 */
async function renamePlatformDomains(
  tx: Executor,
  input: { environmentId: string; environmentSlug: string; projectSlug: string; baseDomain: string | null }
): Promise<void> {
  const baseDomain = input.baseDomain ?? (await tx.select().from(instanceSettings).limit(1))[0]?.baseDomain;
  if (!baseDomain) return;
  const rows = await tx
    .select({ id: domainAttachments.id, host: domainAttachments.host, resourceId: resources.id, slug: resources.slug })
    .from(domainAttachments)
    .innerJoin(resources, eq(resources.id, domainAttachments.resourceId))
    .where(and(eq(resources.environmentId, input.environmentId), eq(domainAttachments.origin, "platform")));
  for (const row of rows) {
    const host = platformHostname({
      resource: row.slug,
      environment: input.environmentSlug,
      project: input.projectSlug,
      baseDomain,
    });
    if (host === row.host) continue;
    // Certificate facts belonged to the old host.
    await tx
      .update(domainAttachments)
      .set({
        host,
        certStatus: "pending",
        certIssuer: null,
        certNotBefore: null,
        certNotAfter: null,
        certError: null,
        updatedAt: sql`now()`,
      })
      .where(eq(domainAttachments.id, row.id));
    await tx
      .update(domainAttachments)
      .set({ redirectTo: host, updatedAt: sql`now()` })
      .where(and(eq(domainAttachments.resourceId, row.resourceId), eq(domainAttachments.redirectTo, row.host)));
  }
}
