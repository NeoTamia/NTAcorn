import {
  AcornError,
  LOCAL_SERVER_ID,
  canTransitionServer,
  type Server,
  type ServerJoinToken,
  type ServerKind,
  type ServerStatus,
} from "@neotamia/ntacorn-contracts";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Database } from "../client";
import { serverJoinTokens, servers } from "../schema";
import type { JoinTokenRepository, ServerRepository } from "./catalog";
import { compact, guarded, opt } from "./support";

// Servers and join tokens of M2 (spec M2 2.1, 2.2, 5). The join token lifecycle carries I22; server
// status changes are conditional updates on the expected current status, so a heartbeat and a
// request racing on one server never both win.

/** SHA-256 of a join token, hex: the only form stored (I22). */
export function hashJoinToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

/** A random join token: 32 bytes, base64url (43 characters). */
export function generateJoinToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

type JoinTokenRow = typeof serverJoinTokens.$inferSelect;

function toJoinToken(row: JoinTokenRow): ServerJoinToken {
  return {
    id: row.id,
    serverId: row.serverId,
    tokenHash: row.tokenHash,
    expiresAt: row.expiresAt,
    ...(row.usedAt ? { usedAt: opt(row.usedAt) } : {}),
  };
}

type ServerRow = typeof servers.$inferSelect;

export function toServer(row: ServerRow): Server {
  return compact({
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind as ServerKind,
    status: row.status as ServerStatus,
    endpoint: opt(row.endpoint),
    expectedEndpointHost: opt(row.expectedEndpointHost),
    baseDomain: opt(row.baseDomain),
    certificateFingerprint: opt(row.certificateFingerprint),
    certificateExpiresAt: opt(row.certificateExpiresAt),
    agentVersion: opt(row.agentVersion),
    dockerVersion: opt(row.dockerVersion),
    lastSeenAt: opt(row.lastSeenAt),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Only the fields given: `undefined` keeps the stored value. */
const defined = <T extends object>(patch: T): Partial<T> =>
  Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<T>;

export function createServerRepository(db: Database): ServerRepository {
  const one = async (where: ReturnType<typeof eq>) => {
    const [row] = await db.select().from(servers).where(where).limit(1);
    return row ? toServer(row) : null;
  };

  return {
    async create(input) {
      const [row] = await guarded(
        { servers_slug_key: ["SLUG_TAKEN", `The server slug "${input.slug}" is already used`] },
        () =>
          db
            .insert(servers)
            .values({
              id: Bun.randomUUIDv7(),
              slug: input.slug,
              name: input.name,
              kind: "remote",
              status: "pending",
              baseDomain: input.baseDomain ?? null,
              expectedEndpointHost: input.expectedEndpointHost ?? null,
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Server insert returned no row");
      return toServer(row);
    },
    get: serverId => one(eq(servers.id, serverId)),
    getBySlug: slug => one(eq(servers.slug, slug)),
    async list() {
      const rows = await db
        .select()
        .from(servers)
        .orderBy(sql`${servers.kind} = 'local' desc`, asc(servers.slug));
      return rows.map(toServer);
    },
    async update(serverId, input) {
      const [row] = await db
        .update(servers)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.baseDomain !== undefined ? { baseDomain: input.baseDomain } : {}),
          ...(input.expectedEndpointHost !== undefined ? { expectedEndpointHost: input.expectedEndpointHost } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(servers.id, serverId))
        .returning();
      return row ? toServer(row) : null;
    },
    async markSeen(serverId, seen = {}) {
      const [row] = await db
        .update(servers)
        .set({ ...defined(seen), lastSeenAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(servers.id, serverId))
        .returning();
      return row ? toServer(row) : null;
    },
    async setIdentity(serverId, identity) {
      const [row] = await db
        .update(servers)
        .set({ ...defined(identity), updatedAt: sql`now()` })
        .where(and(eq(servers.id, serverId), eq(servers.kind, "remote")))
        .returning();
      return row ? toServer(row) : null;
    },
    async transition(serverId, from, to, patch = {}) {
      if (!canTransitionServer(from, to))
        throw new AcornError("CONFIG_CONFLICT", `A server cannot move from ${from} to ${to}`);
      const [row] = await db
        .update(servers)
        .set({ ...defined(patch), status: to, updatedAt: sql`now()` })
        .where(and(eq(servers.id, serverId), eq(servers.status, from)))
        .returning();
      return row ? toServer(row) : null;
    },
    async remove(serverId) {
      if (serverId === LOCAL_SERVER_ID) throw new AcornError("FORBIDDEN", "The local server cannot be removed");
      const rows = await guarded(
        {
          environments_server_id_servers_id_fkey: [
            "SERVER_IN_USE",
            "Environments still use this server: move them first",
          ],
        },
        () =>
          db
            .delete(servers)
            .where(and(eq(servers.id, serverId), eq(servers.kind, "remote")))
            .returning({ id: servers.id })
      );
      return rows.length > 0;
    },
  };
}

export function createJoinTokenRepository(db: Database): JoinTokenRepository {
  return {
    async issue(serverId, { ttlMs }) {
      const token = generateJoinToken();
      const row = await db.transaction(async tx => {
        // A rotation revokes the tokens not used yet: only the newest one can join.
        await tx
          .delete(serverJoinTokens)
          .where(and(eq(serverJoinTokens.serverId, serverId), isNull(serverJoinTokens.usedAt)));
        const [inserted] = await tx
          .insert(serverJoinTokens)
          .values({
            id: Bun.randomUUIDv7(),
            serverId,
            tokenHash: hashJoinToken(token),
            expiresAt: sql`now() + ${ttlMs}::double precision * interval '1 millisecond'`,
          })
          .returning();
        return inserted;
      });
      if (!row) throw new AcornError("INTERNAL_ERROR", "Join token insert returned no row");
      return { token, record: toJoinToken(row) };
    },

    async find(token) {
      const [row] = await db
        .select()
        .from(serverJoinTokens)
        .where(
          and(
            eq(serverJoinTokens.tokenHash, hashJoinToken(token)),
            isNull(serverJoinTokens.usedAt),
            gt(serverJoinTokens.expiresAt, sql`now()`)
          )
        )
        .limit(1);
      return row ? toJoinToken(row) : null;
    },

    async consume(token) {
      // One conditional UPDATE (I22): of concurrent joins with the same token, only the one whose
      // update sees `used_at` still null gets the row back. Expiry follows the database clock.
      const [row] = await db
        .update(serverJoinTokens)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(serverJoinTokens.tokenHash, hashJoinToken(token)),
            isNull(serverJoinTokens.usedAt),
            gt(serverJoinTokens.expiresAt, sql`now()`)
          )
        )
        .returning();
      return row ? toJoinToken(row) : null;
    },
  };
}
