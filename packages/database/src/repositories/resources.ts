import {
  AcornError,
  RESOURCE_TRANSITIONS,
  ResourceSpecSchema,
  hasErrors,
  isExposed,
  manualCertificateRef,
  validateRedirects,
  validateResourceSpec,
  type CertificateStatus,
  type Domain,
  type DomainAttachment,
  type DomainOrigin,
  type Resource,
  type ResourceSpec,
  type ResourceStatus,
  type ResourceType,
  type TlsStrategy,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Database } from "../client";
import { fromJsonb, toJsonb } from "../json";
import { deployments, domainAttachments, environments, resources } from "../schema";
import type { DomainRepository, ResourceRepository } from "./catalog";
import { compact, guarded, opt, type Executor } from "./support";

type ResourceRow = typeof resources.$inferSelect;
type DomainRow = typeof domainAttachments.$inferSelect;

export function toResource(row: ResourceRow): Resource {
  const spec = fromJsonb(ResourceSpecSchema, row.spec, { table: "resources", column: "spec", id: row.id });
  if (!spec) throw new AcornError("INTERNAL_ERROR", `Resource ${row.id} has no spec`);
  return {
    id: row.id,
    environmentId: row.environmentId,
    slug: row.slug,
    name: row.name,
    type: row.type as ResourceType,
    status: row.status as ResourceStatus,
    spec,
    specVersion: row.specVersion,
    lastRevision: row.lastRevision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toDomain(row: DomainRow): Domain {
  return compact({
    id: row.id,
    resourceId: row.resourceId,
    host: row.host,
    origin: row.origin as DomainOrigin,
    tls: opt(row.tlsStrategy) as TlsStrategy | undefined,
    primary: row.isPrimary,
    redirectTo: opt(row.redirectTo),
    redirectPermanent: row.redirectPermanent,
    manualCertificateId: opt(row.manualCertificateRef),
    certificate: compact({
      status: row.certStatus as CertificateStatus,
      issuer: opt(row.certIssuer),
      notBefore: opt(row.certNotBefore),
      notAfter: opt(row.certNotAfter),
      error: opt(row.certError),
    }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** The routing view of a domain, as the configuration engine and the edge read it. */
export function toAttachment(domain: Domain): DomainAttachment {
  return compact({
    host: domain.host,
    origin: domain.origin,
    primary: domain.primary || undefined,
    tls: domain.tls,
    redirectTo: domain.redirectTo,
    redirectPermanent: domain.redirectPermanent,
    // M5-L: the uploaded certificate, never its PEM; served once the strategy is `manual`.
    manualCertificateRef: domain.manualCertificateId ? manualCertificateRef(domain.manualCertificateId) : undefined,
  });
}

function checkedSpec(spec: ResourceSpec): ResourceSpec {
  const value = toJsonb(ResourceSpecSchema, spec, "spec");
  const issues = validateResourceSpec(value);
  if (hasErrors(issues))
    throw new AcornError("VALIDATION_ERROR", `Invalid spec at ${issues[0]?.path || "/"}: ${issues[0]?.message}`);
  return value;
}

const DOMAIN_CONSTRAINTS = {
  domain_attachments_host_key: ["DOMAIN_TAKEN", "This host is already attached to a resource"],
  domain_attachments_one_primary: ["PRIMARY_DOMAIN_CONFLICT", "Another domain of the resource is primary"],
  domain_attachments_no_self_redirect: ["REDIRECT_INVALID", "A domain cannot redirect to itself"],
} as const satisfies Record<string, [AcornError["code"], string]>;

/** Locks the resource row: domain changes of one resource are serialized, so I9 holds across requests. */
async function lockResource(tx: Executor, resourceId: string): Promise<ResourceRow> {
  const [row] = await tx.select().from(resources).where(eq(resources.id, resourceId)).for("update");
  if (!row) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
  return row;
}

async function domainsOf(tx: Executor, resourceId: string): Promise<DomainRow[]> {
  return tx
    .select()
    .from(domainAttachments)
    .where(eq(domainAttachments.resourceId, resourceId))
    .orderBy(asc(domainAttachments.createdAt), asc(domainAttachments.id));
}

/** I9 on the set of domains the resource would have. */
function ensureRedirects(rows: Pick<DomainRow, "host" | "origin" | "redirectTo">[]): void {
  const issues = validateRedirects({
    domains: rows.map(row =>
      compact({ host: row.host, origin: row.origin as DomainOrigin, redirectTo: opt(row.redirectTo) })
    ),
  });
  if (issues[0]) throw new AcornError("REDIRECT_INVALID", issues[0].message);
}

const insertPlatformDomain = (tx: Executor, resourceId: string, host: string) =>
  tx
    .insert(domainAttachments)
    .values({ id: Bun.randomUUIDv7(), resourceId, host: host.toLowerCase(), origin: "platform" });

export function createResourceRepository(db: Database): ResourceRepository {
  return {
    async create(environmentId, input, options) {
      const spec = checkedSpec(input.spec);
      return guarded(
        {
          resources_environment_slug_key: ["SLUG_TAKEN", `The resource slug "${input.slug}" is already used`],
          resources_environment_id_environments_id_fkey: [
            "ENVIRONMENT_NOT_FOUND",
            `Environment ${environmentId} not found`,
          ],
          ...DOMAIN_CONSTRAINTS,
        },
        () =>
          db.transaction(async tx => {
            const [row] = await tx
              .insert(resources)
              .values({
                id: Bun.randomUUIDv7(),
                environmentId,
                slug: input.slug,
                name: input.name,
                type: spec.type,
                spec,
              })
              .returning();
            if (!row) throw new AcornError("INTERNAL_ERROR", "Resource insert returned no row");
            // The platform hostname follows the exposure (I10), in the same transaction.
            if (options?.platformHost && isExposed(spec)) await insertPlatformDomain(tx, row.id, options.platformHost);
            return toResource(row);
          })
      );
    },
    async listByEnvironment(environmentId) {
      const rows = await db
        .select()
        .from(resources)
        .where(eq(resources.environmentId, environmentId))
        .orderBy(asc(resources.slug));
      return rows.map(toResource);
    },
    async findById(resourceId) {
      const [row] = await db.select().from(resources).where(eq(resources.id, resourceId)).limit(1);
      return row ? toResource(row) : null;
    },
    async update(resourceId, input, expectedSpecVersion, options) {
      const spec = input.spec ? checkedSpec(input.spec) : undefined;
      return guarded(DOMAIN_CONSTRAINTS, () =>
        db.transaction(async tx => {
          const [row] = await tx
            .update(resources)
            .set({
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(spec ? { spec, type: spec.type } : {}),
              specVersion: sql`${resources.specVersion} + 1`,
              updatedAt: sql`now()`,
            })
            .where(and(eq(resources.id, resourceId), eq(resources.specVersion, expectedSpecVersion)))
            .returning();
          if (!row) return null;
          if (spec) {
            const domains = await domainsOf(tx, resourceId);
            const platform = domains.find(domain => domain.origin === "platform");
            if (isExposed(spec)) {
              if (!platform && options?.platformHost) await insertPlatformDomain(tx, resourceId, options.platformHost);
            } else if (domains.some(domain => domain.origin === "custom")) {
              // I10: an unexposed resource has no domain. Custom domains are never dropped silently.
              throw new AcornError(
                "CONFIG_CONFLICT",
                "Detach the custom domains of the resource before removing its exposure"
              );
            } else if (platform) {
              await tx.delete(domainAttachments).where(eq(domainAttachments.id, platform.id));
            }
          }
          return toResource(row);
        })
      );
    },
    async setStatus(resourceId, status) {
      // Only the moves of RESOURCE_TRANSITIONS: a resource being deleted never comes back.
      const from = (Object.keys(RESOURCE_TRANSITIONS) as ResourceStatus[]).filter(current =>
        RESOURCE_TRANSITIONS[current].includes(status)
      );
      if (from.length === 0) return false;
      const rows = await db
        .update(resources)
        .set({ status, updatedAt: sql`now()` })
        .where(and(eq(resources.id, resourceId), inArray(resources.status, from)))
        .returning({ id: resources.id });
      return rows.length > 0;
    },
    async remove(resourceId) {
      const rows = await db.delete(resources).where(eq(resources.id, resourceId)).returning({ id: resources.id });
      return rows.length > 0;
    },
  };
}

export function createDomainRepository(db: Database): DomainRepository {
  return {
    async attach(resourceId, input) {
      const host = input.host.toLowerCase();
      return guarded(DOMAIN_CONSTRAINTS, () =>
        db.transaction(async tx => {
          const resource = toResource(await lockResource(tx, resourceId));
          if (!isExposed(resource.spec))
            throw new AcornError("VALIDATION_ERROR", "Only a resource exposed over HTTP can have domains (I10)");
          const existing = await domainsOf(tx, resourceId);
          const redirectTo = input.redirectTo?.toLowerCase();
          ensureRedirects([...existing, { host, origin: input.origin, redirectTo: redirectTo ?? null }]);
          const [row] = await tx
            .insert(domainAttachments)
            .values({
              id: Bun.randomUUIDv7(),
              resourceId,
              host,
              origin: input.origin,
              tlsStrategy: input.tls ?? null,
              isPrimary: input.primary ?? false,
              redirectTo: redirectTo ?? null,
              redirectPermanent: input.redirectPermanent ?? true,
            })
            .returning();
          if (!row) throw new AcornError("INTERNAL_ERROR", "Domain insert returned no row");
          return toDomain(row);
        })
      );
    },
    async listByResource(resourceId) {
      return (await domainsOf(db, resourceId)).map(toDomain);
    },
    async findById(domainId) {
      const [row] = await db.select().from(domainAttachments).where(eq(domainAttachments.id, domainId)).limit(1);
      return row ? toDomain(row) : null;
    },
    async update(domainId, input) {
      return guarded(DOMAIN_CONSTRAINTS, () =>
        db.transaction(async tx => {
          const [current] = await tx.select().from(domainAttachments).where(eq(domainAttachments.id, domainId));
          if (!current) return null;
          await lockResource(tx, current.resourceId);
          const redirectTo =
            input.redirectTo === undefined ? current.redirectTo : (input.redirectTo?.toLowerCase() ?? null);
          const existing = await domainsOf(tx, current.resourceId);
          ensureRedirects(existing.map(row => (row.id === domainId ? { ...row, redirectTo } : row)));
          const [row] = await tx
            .update(domainAttachments)
            .set({
              ...(input.tls !== undefined ? { tlsStrategy: input.tls } : {}),
              ...(input.primary !== undefined ? { isPrimary: input.primary } : {}),
              ...(input.redirectTo !== undefined ? { redirectTo } : {}),
              ...(input.redirectPermanent !== undefined ? { redirectPermanent: input.redirectPermanent } : {}),
              updatedAt: sql`now()`,
            })
            .where(eq(domainAttachments.id, domainId))
            .returning();
          return row ? toDomain(row) : null;
        })
      );
    },
    async detach(domainId) {
      return db.transaction(async tx => {
        const [current] = await tx.select().from(domainAttachments).where(eq(domainAttachments.id, domainId));
        if (!current) return false;
        await lockResource(tx, current.resourceId);
        const remaining = (await domainsOf(tx, current.resourceId)).filter(row => row.id !== domainId);
        // A domain another one redirects to cannot go first (I9).
        ensureRedirects(remaining);
        await tx.delete(domainAttachments).where(eq(domainAttachments.id, domainId));
        return true;
      });
    },
    async listProbeTargets(serverId, { resourceId } = {}) {
      const rows = await db
        .select({ domain: domainAttachments, projectId: environments.projectId, environmentId: environments.id })
        .from(domainAttachments)
        .innerJoin(resources, eq(resources.id, domainAttachments.resourceId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(
          and(
            eq(environments.serverId, serverId),
            resourceId === undefined ? undefined : eq(resources.id, resourceId),
            or(isNull(domainAttachments.tlsStrategy), ne(domainAttachments.tlsStrategy, "off")),
            // Only what the edge routes: a resource never activated has no route to probe.
            sql`exists (select 1 from ${deployments} where ${deployments.resourceId} = ${resources.id}
              and ${deployments.status} = 'active')`
          )
        )
        .orderBy(asc(domainAttachments.host));
      return rows.map(row => ({
        domain: toDomain(row.domain),
        projectId: row.projectId,
        environmentId: row.environmentId,
      }));
    },
    async updateCertificate(host, certificate) {
      const [row] = await db
        .update(domainAttachments)
        .set({
          certStatus: certificate.status,
          certIssuer: certificate.issuer ?? null,
          certNotBefore: certificate.notBefore ?? null,
          certNotAfter: certificate.notAfter ?? null,
          certError: certificate.error ?? null,
          updatedAt: sql`now()`,
        })
        .where(eq(domainAttachments.host, host.toLowerCase()))
        .returning();
      return row ? toDomain(row) : null;
    },
  };
}
