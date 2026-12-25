import { AcornError, type ServerJoinToken } from "@neotamia/ntacorn-contracts";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Database } from "../client";
import { serverJoinTokens } from "../schema";
import type { JoinTokenRepository, ServerRepository } from "./catalog";
import { opt } from "./support";

// Servers and join tokens of M2 (spec M2 5). The foundation implements the join token lifecycle,
// which carries I22; the server repository is a skeleton filled by lot M.

const notImplemented = (): never => {
  throw new Error("not implemented");
};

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

export function createServerRepository(_db: Database): ServerRepository {
  return {
    create: notImplemented,
    get: notImplemented,
    getBySlug: notImplemented,
    list: notImplemented,
    update: notImplemented,
    markSeen: notImplemented,
    transition: notImplemented,
    remove: notImplemented,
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
