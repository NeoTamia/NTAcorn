import {
  API_TOKEN_DISPLAY_LENGTH,
  API_TOKEN_PREFIX,
  AcornError,
  DEFAULT_ORGANIZATION_ID,
  type ApiToken,
  type ApiTokenRecord,
  type ApiTokenScope,
  type Invitation,
  type InvitationRecord,
  type Membership,
  type Organization,
  type OrganizationRole,
  type PrincipalProjectRole,
  type ProjectRole,
  type User,
} from "@neotamia/ntacorn-contracts";
import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Database } from "../client";
import { apiTokens, organizations } from "../schema";
import { compact, notImplemented, opt } from "./support";

// Users, organizations, roles, invitations and personal API tokens of M4 (spec M4 2, lot U). Users
// themselves are Better Auth's (`auth_user`); these repositories only read them. Secrets are random
// 32 bytes, base64url, and only their SHA-256 is stored, like the join tokens (I22).

/** SHA-256 of a token, hex: the only form of an invitation, device code or API token stored. */
export function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

/** 32 random bytes, base64url (43 characters). */
export function generateSecret(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

const API_TOKEN_PATTERN = /^acorn_pat_[A-Za-z0-9_-]{43}$/;

/** True for a string shaped like a personal API token: the authenticator ignores anything else. */
export function isApiTokenSecret(value: string): boolean {
  return API_TOKEN_PATTERN.test(value);
}

/** A new personal API token: `acorn_pat_` then 32 random bytes, and what is stored of it. */
export function generateApiToken(): { secret: string; prefix: string; tokenHash: string } {
  const secret = `${API_TOKEN_PREFIX}${generateSecret()}`;
  return {
    secret,
    prefix: secret.slice(0, API_TOKEN_PREFIX.length + API_TOKEN_DISPLAY_LENGTH),
    tokenHash: hashToken(secret),
  };
}

export interface OrganizationRepository {
  /** The `default` organization, inserted by the migration (M4-A). */
  getDefault(): Promise<Organization>;
  get(orgId: string): Promise<Organization | null>;
  list(): Promise<Organization[]>;
}

export interface MembershipRepository {
  get(orgId: string, userId: string): Promise<Membership | null>;
  listByOrg(orgId: string): Promise<Membership[]>;
  listByUser(userId: string): Promise<Membership[]>;
  /** Creates the membership or changes its role. Refused (CONFIG_CONFLICT) when it demotes the last owner. */
  upsert(input: { orgId: string; userId: string; role: OrganizationRole }): Promise<Membership>;
  /** Refused (CONFIG_CONFLICT) for the last owner. The user's project roles in the organization go too. */
  remove(orgId: string, userId: string): Promise<boolean>;
}

export interface ProjectRoleRepository {
  listByUser(userId: string): Promise<ProjectRole[]>;
  listByProject(projectId: string): Promise<ProjectRole[]>;
  /** Replaces every project role of the user in one transaction; conditions are validated. */
  replaceForUser(userId: string, roles: PrincipalProjectRole[]): Promise<ProjectRole[]>;
}

/** What a Principal carries for a user in an organization. */
export interface UserGrants {
  roles: OrganizationRole[];
  projectRoles: PrincipalProjectRole[];
}

export interface UserRepository {
  /** Members of the organization, with their role and project roles, by email. */
  list(orgId: string): Promise<User[]>;
  get(orgId: string, userId: string): Promise<User | null>;
  /** Null when the user is not a member of the organization. */
  grantsOf(userId: string, orgId: string): Promise<UserGrants | null>;
  /** True once an organization has an owner: the bootstrap link no longer works. */
  hasOwner(): Promise<boolean>;
}

export interface CreateInvitationInput {
  orgId: string;
  /** Lowercased by the repository. */
  email: string;
  role: OrganizationRole;
  projectRoles: PrincipalProjectRole[];
  invitedBy?: string | undefined;
  /** INVITATION_TTL_MS. */
  ttlMs: number;
}

export interface InvitationRepository {
  /** A pending invitation of the same address in the organization is replaced. The token is returned once. */
  create(input: CreateInvitationInput): Promise<{ token: string; invitation: Invitation }>;
  /** Pending (not accepted) invitations, expired ones included, newest first. */
  listPending(orgId: string): Promise<Invitation[]>;
  /** The invitation when it could be accepted now (known, pending, not expired). */
  findByToken(token: string): Promise<InvitationRecord | null>;
  /**
   * Accepts the invitation for the user, atomically: one conditional UPDATE on the database clock,
   * then the membership and the project roles in the same transaction. Null when the token is
   * unknown, expired or already used (INVITATION_INVALID).
   */
  accept(token: string, userId: string): Promise<Invitation | null>;
  revoke(invitationId: string): Promise<boolean>;
}

export interface CreateApiTokenInput {
  userId: string;
  name: string;
  scopes: ApiTokenScope[];
  expiresAt?: Date | undefined;
}

/** A known API token: `expired` once its expiry passed on the database clock (TOKEN_EXPIRED). */
export type ApiTokenCheck = { status: "valid" | "expired"; token: ApiTokenRecord };

export interface ApiTokenRepository {
  /** The secret is returned once; only its hash is stored. */
  create(input: CreateApiTokenInput): Promise<{ secret: string; token: ApiToken }>;
  /** Tokens of the user, newest first. */
  listByUser(userId: string): Promise<ApiToken[]>;
  /** Looks the secret up by its hash. Null for a malformed, unknown or revoked secret. */
  verify(secret: string): Promise<ApiTokenCheck | null>;
  /** Sets lastUsedAt, at most once a minute per token so that every request does not write. */
  touch(tokenId: string): Promise<void>;
  /** Deletes the token of the user. False when the user has no such token. */
  revoke(userId: string, tokenId: string): Promise<boolean>;
}

type OrganizationRow = typeof organizations.$inferSelect;

function toOrganization(row: OrganizationRow): Organization {
  return { id: row.id, slug: row.slug, name: row.name, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export function createOrganizationRepository(db: Database): OrganizationRepository {
  const get = async (orgId: string) => {
    const [row] = await db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
    return row ? toOrganization(row) : null;
  };
  return {
    async getDefault() {
      const organization = await get(DEFAULT_ORGANIZATION_ID);
      if (!organization) throw new AcornError("INTERNAL_ERROR", "The default organization is missing");
      return organization;
    },
    get,
    async list() {
      const rows = await db.select().from(organizations).orderBy(asc(organizations.slug));
      return rows.map(toOrganization);
    },
  };
}

type ApiTokenRow = typeof apiTokens.$inferSelect;

function toApiTokenRecord(row: ApiTokenRow): ApiTokenRecord {
  return compact({
    id: row.id,
    userId: row.userId,
    name: row.name,
    prefix: row.prefix,
    // The check constraint keeps the column within the scopes of the contracts.
    scopes: row.scopes as ApiTokenScope[],
    lastUsedAt: opt(row.lastUsedAt),
    expiresAt: opt(row.expiresAt),
    createdAt: row.createdAt,
    tokenHash: row.tokenHash,
  });
}

function toApiToken(row: ApiTokenRow): ApiToken {
  const { tokenHash: _, ...token } = toApiTokenRecord(row);
  return token;
}

export function createApiTokenRepository(db: Database): ApiTokenRepository {
  return {
    async create(input) {
      const { secret, prefix, tokenHash } = generateApiToken();
      const [row] = await db
        .insert(apiTokens)
        .values({
          id: Bun.randomUUIDv7(),
          userId: input.userId,
          name: input.name,
          prefix,
          tokenHash,
          scopes: input.scopes,
          expiresAt: input.expiresAt ?? null,
        })
        .returning();
      if (!row) throw new AcornError("INTERNAL_ERROR", "API token insert returned no row");
      return { secret, token: toApiToken(row) };
    },

    async listByUser(userId) {
      const rows = await db
        .select()
        .from(apiTokens)
        .where(eq(apiTokens.userId, userId))
        .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id));
      return rows.map(toApiToken);
    },

    async verify(secret) {
      // The format check keeps arbitrary bearer values (the admin token, a session) from a lookup.
      if (!isApiTokenSecret(secret)) return null;
      // The lookup is by the hash of a 256-bit secret: its timing reveals nothing usable.
      const [row] = await db
        .select({
          token: apiTokens,
          expired: sql<boolean>`${apiTokens.expiresAt} is not null and ${apiTokens.expiresAt} <= now()`,
        })
        .from(apiTokens)
        .where(eq(apiTokens.tokenHash, hashToken(secret)))
        .limit(1);
      if (!row) return null;
      return { status: row.expired ? "expired" : "valid", token: toApiTokenRecord(row.token) };
    },

    async touch(tokenId) {
      await db
        .update(apiTokens)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(apiTokens.id, tokenId),
            or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, sql`now() - interval '1 minute'`))
          )
        );
    },

    async revoke(userId, tokenId) {
      const rows = await db
        .delete(apiTokens)
        .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)))
        .returning({ id: apiTokens.id });
      return rows.length > 0;
    },
  };
}

export interface AuthRepositories {
  organizations: OrganizationRepository;
  memberships: MembershipRepository;
  projectRoles: ProjectRoleRepository;
  users: UserRepository;
  invitations: InvitationRepository;
  apiTokens: ApiTokenRepository;
}

/** Organizations and API tokens are implemented; lot U implements the others. */
export function createAuthRepositories(db: Database): AuthRepositories {
  return {
    organizations: createOrganizationRepository(db),
    memberships: notImplemented<MembershipRepository>("memberships"),
    projectRoles: notImplemented<ProjectRoleRepository>("projectRoles"),
    users: notImplemented<UserRepository>("users"),
    invitations: notImplemented<InvitationRepository>("invitations"),
    apiTokens: createApiTokenRepository(db),
  };
}
