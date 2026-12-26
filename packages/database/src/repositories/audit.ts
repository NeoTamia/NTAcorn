import type { AuditEvent, AuditEventInput, AuditEventList, AuditLog, AuditQuery } from "@neotamia/ntacorn-contracts";
import { and, desc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import type { Database } from "../client";
import { auditEvents } from "../schema";
import { compact, opt } from "./support";

// Audit log of M4 (spec M4 2, lot V): table `audit_events`, append-only (a trigger refuses UPDATE).
// Ids are UUIDv7, so `before` pages by id. Actors are plain values: the trail outlives users.

export interface AuditEventRepository extends AuditLog {
  /** Most recent first, at most `limit` (default 100), filtered by the query. */
  list(query: AuditQuery): Promise<AuditEventList>;
  /** Deletes the events older than the retention. Returns how many went. */
  purge(options: { olderThanMs: number }): Promise<number>;
}

const DEFAULT_LIMIT = 100;
// Limits of AuditEventInputSchema: a longer value from a client header is cut, not refused.
const IP_LENGTH = 64;
const USER_AGENT_LENGTH = 512;

type AuditRow = typeof auditEvents.$inferSelect;

function toAuditEvent(row: AuditRow): AuditEvent {
  return compact({
    id: row.id,
    at: row.at,
    actor: compact({
      subject: row.actorSubject,
      kind: row.actorKind as AuditEvent["actor"]["kind"],
      userId: opt(row.actorUserId),
      orgId: opt(row.actorOrgId),
      tokenId: opt(row.actorTokenId),
    }),
    action: row.action,
    target: row.targetType ? compact({ type: row.targetType, id: opt(row.targetId) }) : undefined,
    outcome: row.outcome as AuditEvent["outcome"],
    ip: opt(row.ip),
    userAgent: opt(row.userAgent),
    data: opt(row.data),
  });
}

function filters(query: AuditQuery): SQL[] {
  const where: SQL[] = [];
  if (query.before) where.push(lt(auditEvents.id, query.before));
  if (query.from) where.push(gte(auditEvents.at, new Date(query.from)));
  if (query.to) where.push(lt(auditEvents.at, new Date(query.to)));
  if (query.action) where.push(eq(auditEvents.action, query.action));
  if (query.actor) where.push(eq(auditEvents.actorSubject, query.actor));
  if (query.targetType) where.push(eq(auditEvents.targetType, query.targetType));
  if (query.targetId) where.push(eq(auditEvents.targetId, query.targetId));
  if (query.outcome) where.push(eq(auditEvents.outcome, query.outcome));
  return where;
}

export function createAuditEventRepository(db: Database): AuditEventRepository {
  return {
    async record(event: AuditEventInput) {
      await db.insert(auditEvents).values({
        id: Bun.randomUUIDv7(),
        actorSubject: event.actor.subject,
        actorKind: event.actor.kind,
        actorUserId: event.actor.userId ?? null,
        actorOrgId: event.actor.orgId ?? null,
        actorTokenId: event.actor.tokenId ?? null,
        action: event.action,
        targetType: event.target?.type ?? null,
        targetId: event.target?.id ?? null,
        outcome: event.outcome,
        ip: event.ip?.slice(0, IP_LENGTH) ?? null,
        userAgent: event.userAgent?.slice(0, USER_AGENT_LENGTH) ?? null,
        data: event.data && Object.keys(event.data).length > 0 ? event.data : null,
      });
    },

    async list(query) {
      const limit = query.limit ?? DEFAULT_LIMIT;
      // One more row than asked tells whether another page follows.
      const rows = await db
        .select()
        .from(auditEvents)
        .where(and(...filters(query)))
        .orderBy(desc(auditEvents.id))
        .limit(limit + 1);
      const items = rows.slice(0, limit).map(toAuditEvent);
      const last = items.at(-1);
      return rows.length > limit && last ? { items, nextCursor: last.id } : { items };
    },

    async purge({ olderThanMs }) {
      // The database clock decides, like the other expiries.
      const removed = await db
        .delete(auditEvents)
        .where(lt(auditEvents.at, sql`now() - make_interval(secs => ${olderThanMs / 1000})`))
        .returning({ id: auditEvents.id });
      return removed.length;
    },
  };
}
