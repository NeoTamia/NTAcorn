import {
  AcornError,
  DEFAULT_ENVIRONMENT,
  DEFAULT_INSTANCE_DEFAULTS,
  EnvironmentDefaultsSchema,
  GitSourceSchema,
  InstanceDefaultsSchema,
  PreviewInfoSchema,
  ProjectDefaultsSchema,
  type Environment,
  type EnvironmentKind,
  type InstanceSettingsView,
  type LifecycleStatus,
  type Project,
} from "@neotamia/ntacorn-contracts";
import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "../client";
import { fromJsonb, toJsonb } from "../json";
import { environments, instanceSettings, projects } from "../schema";
import type { EnvironmentRepository, InstanceSettingsRepository, ProjectRepository } from "./catalog";
import { compact, guarded, opt } from "./support";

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
      const [row] = await db
        .update(instanceSettings)
        .set({
          ...(input.baseDomain !== undefined ? { baseDomain: input.baseDomain } : {}),
          ...(input.previewDomain !== undefined ? { previewDomain: input.previewDomain } : {}),
          ...(input.defaults !== undefined
            ? { defaults: toJsonb(InstanceDefaultsSchema, input.defaults, "defaults") }
            : {}),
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
      const [row] = await db
        .update(projects)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.defaults !== undefined
            ? { defaults: toJsonb(ProjectDefaultsSchema, input.defaults, "defaults") }
            : {}),
          ...(input.source !== undefined ? { source: toJsonb(GitSourceSchema, input.source, "source") } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(projects.id, projectId))
        .returning();
      return row ? toProject(row) : null;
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
      const [row] = await guarded(
        {
          environments_project_slug_key: ["SLUG_TAKEN", `The environment slug "${input.slug}" is already used`],
          environments_project_id_projects_id_fkey: ["PROJECT_NOT_FOUND", `Project ${projectId} not found`],
        },
        () =>
          db
            .insert(environments)
            .values({
              id: Bun.randomUUIDv7(),
              projectId,
              slug: input.slug,
              name: input.name,
              kind: "permanent",
              defaults,
            })
            .returning()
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
    // Skeleton of M2 (lot M): I20 and I21 checks, then the update of server_id.
    async assignServer() {
      throw new Error("not implemented");
    },
  };
}
