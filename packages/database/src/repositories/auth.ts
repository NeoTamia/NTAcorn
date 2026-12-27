import {
  API_TOKEN_DISPLAY_LENGTH,
  API_TOKEN_PREFIX,
  AcornError,
  ApiTokenScopeSchema,
  DEFAULT_ORGANIZATION_ID,
  PrincipalProjectRoleSchema,
  ProjectRoleConditionsSchema,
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
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { fromJsonb, toJsonb } from "../json";
import {
  apiTokens,
  authPasskeys,
  authUsers,
  authVerifications,
  invitations,
  memberships,
  organizations,
  projectRoles,
  projects,
} from "../schema";
import { compact, opt, type Executor } from "./support";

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
  /** The account of a user, member or not: what authentication needs to know about it. */
  identity(userId: string): Promise<UserIdentity | null>;
}

/** What the authenticators and the invitation checks read of a Better Auth user. */
export interface UserIdentity {
  id: string;
  /** Lowercase, as Better Auth stores it. */
  email: string;
  name: string;
  twoFactorEnabled: boolean;
  /** At least one passkey: it counts as a second factor (M4-B). */
  hasPasskey: boolean;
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
  /** True when the address has an invitation it could accept now, in any organization. */
  pendingFor(email: string): Promise<boolean>;
  /**
   * Accepts the invitation for the user, atomically: one conditional UPDATE on the database clock,
   * then the membership and the project roles in the same transaction. Null when the token is
   * unknown, expired or already used (INVITATION_INVALID).
   */
  accept(token: string, userId: string): Promise<Invitation | null>;
  /** Deletes a pending invitation of the organization. False when there is none. */
  revoke(orgId: string, invitationId: string): Promise<boolean>;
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
  /** A token by its id, whoever owns it: the guard reads its owner (`ownerId`). */
  get(tokenId: string): Promise<ApiToken | null>;
  /** Deletes a token whoever owns it (an admin revoking another user's token). */
  revokeById(tokenId: string): Promise<boolean>;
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

    async get(tokenId) {
      const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)).limit(1);
      return row ? toApiToken(row) : null;
    },

    async revokeById(tokenId) {
      const rows = await db.delete(apiTokens).where(eq(apiTokens.id, tokenId)).returning({ id: apiTokens.id });
      return rows.length > 0;
    },
  };
}

/**
 * What the UI decides on a device code (`acorn login`): the API token the CLI receives on its next
 * poll, or a refusal.
 */
export type DeviceDecision =
  | {
      status: "approved";
      userId: string;
      /** Absent: the client name the CLI gave, else `acorn login`. */
      name?: string | undefined;
      scopes: ApiTokenScope[];
      expiresAt?: string | undefined;
    }
  | { status: "denied" };

/** A poll of the CLI: `unknown` covers a code never issued and one already consumed. */
export type DevicePoll =
  | { status: "pending" }
  | { status: "unknown" }
  | { status: "expired" }
  | { status: "denied" }
  | (Extract<DeviceDecision, { status: "approved" }> & { name: string });

export interface DeviceLoginRepository {
  /** Stores a pending code (hashes only) until `expiresAt`; expired codes are purged on the way. */
  start(input: {
    deviceCodeHash: string;
    userCodeHash: string;
    clientName?: string | undefined;
    ttlMs: number;
  }): Promise<{
    expiresAt: Date;
  }>;
  /**
   * The pending, unexpired code of a user code, as the approval page shows it (security review
   * L1). Undefined when there is none, or when it was already decided.
   */
  inspect(
    userCodeHash: string
  ): Promise<{ clientName?: string | undefined; createdAt: Date; expiresAt: Date } | undefined>;
  /** Records the decision on a pending, unexpired code. False when there is none for the user code. */
  decide(userCodeHash: string, decision: DeviceDecision): Promise<boolean>;
  /** The state of a code. A decision is consumed by the poll that reads it: it is returned once. */
  poll(deviceCodeHash: string): Promise<DevicePoll>;
}

type MembershipRow = typeof memberships.$inferSelect;
type ProjectRoleRow = typeof projectRoles.$inferSelect;
type InvitationRow = typeof invitations.$inferSelect;
type AuthUserRow = typeof authUsers.$inferSelect;

const PROJECT_ROLE_LIST = Type.Array(PrincipalProjectRoleSchema);

const LAST_OWNER = "The organization must keep at least one owner";

function toMembership(row: MembershipRow): Membership {
  // The check constraint keeps the column within the organization roles.
  return {
    userId: row.userId,
    orgId: row.orgId,
    role: row.role as OrganizationRole,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function conditionsOf(row: ProjectRoleRow) {
  const conditions = fromJsonb(ProjectRoleConditionsSchema, row.conditions, {
    table: "project_roles",
    column: "conditions",
    id: `${row.userId}/${row.projectId}`,
  });
  return conditions && Object.keys(conditions).length > 0 ? conditions : undefined;
}

function toProjectRole(row: ProjectRoleRow): ProjectRole {
  return compact({
    userId: row.userId,
    projectId: row.projectId,
    // The check constraint keeps the column within the project roles.
    role: row.role as ProjectRole["role"],
    conditions: conditionsOf(row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function toPrincipalProjectRole(row: ProjectRoleRow): PrincipalProjectRole {
  return compact({
    projectId: row.projectId,
    role: row.role as PrincipalProjectRole["role"],
    conditions: conditionsOf(row),
  });
}

/** Owners of the organization, locked until the transaction ends, so two demotions cannot both pass. */
async function lockedOwners(tx: Executor, orgId: string): Promise<string[]> {
  const rows = await tx
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.orgId, orgId), eq(memberships.role, "owner")))
    .for("update");
  return rows.map(row => row.userId);
}

export function createMembershipRepository(db: Database): MembershipRepository {
  return {
    async get(orgId, userId) {
      const [row] = await db
        .select()
        .from(memberships)
        .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)))
        .limit(1);
      return row ? toMembership(row) : null;
    },
    async listByOrg(orgId) {
      const rows = await db
        .select()
        .from(memberships)
        .where(eq(memberships.orgId, orgId))
        .orderBy(asc(memberships.createdAt));
      return rows.map(toMembership);
    },
    async listByUser(userId) {
      const rows = await db
        .select()
        .from(memberships)
        .where(eq(memberships.userId, userId))
        .orderBy(asc(memberships.createdAt));
      return rows.map(toMembership);
    },
    upsert(input) {
      return db.transaction(async tx => {
        const owners = await lockedOwners(tx, input.orgId);
        if (input.role !== "owner" && owners.length === 1 && owners[0] === input.userId)
          throw new AcornError("CONFIG_CONFLICT", LAST_OWNER);
        const [row] = await tx
          .insert(memberships)
          .values({ orgId: input.orgId, userId: input.userId, role: input.role })
          .onConflictDoUpdate({
            target: [memberships.orgId, memberships.userId],
            set: { role: input.role, updatedAt: sql`now()` },
          })
          .returning();
        if (!row) throw new AcornError("INTERNAL_ERROR", "Membership upsert returned no row");
        return toMembership(row);
      });
    },
    remove(orgId, userId) {
      return db.transaction(async tx => {
        const owners = await lockedOwners(tx, orgId);
        if (owners.length === 1 && owners[0] === userId) throw new AcornError("CONFIG_CONFLICT", LAST_OWNER);
        const removed = await tx
          .delete(memberships)
          .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)))
          .returning({ userId: memberships.userId });
        if (removed.length === 0) return false;
        // The project roles of the organization's projects go with the membership.
        await tx
          .delete(projectRoles)
          .where(
            and(
              eq(projectRoles.userId, userId),
              inArray(
                projectRoles.projectId,
                tx.select({ id: projects.id }).from(projects).where(eq(projects.orgId, orgId))
              )
            )
          );
        return true;
      });
    },
  };
}

/** Rejects a role list that names a project twice or carries invalid conditions. */
function checkProjectRoles(roles: PrincipalProjectRole[]): void {
  toJsonb(PROJECT_ROLE_LIST, roles, "projectRoles");
  if (new Set(roles.map(role => role.projectId)).size !== roles.length)
    throw new AcornError("VALIDATION_ERROR", "A project appears twice in the project roles");
}

/** Inserts the roles of the user on the listed projects of the organization; unknown projects are skipped. */
async function grantProjectRoles(
  tx: Executor,
  userId: string,
  orgId: string,
  roles: PrincipalProjectRole[]
): Promise<void> {
  if (roles.length === 0) return;
  const existing = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.orgId, orgId),
        inArray(
          projects.id,
          roles.map(role => role.projectId)
        )
      )
    );
  const known = new Set(existing.map(row => row.id));
  const rows = roles
    .filter(role => known.has(role.projectId))
    .map(role => ({ userId, projectId: role.projectId, role: role.role, conditions: role.conditions ?? {} }));
  if (rows.length === 0) return;
  await tx
    .insert(projectRoles)
    .values(rows)
    .onConflictDoUpdate({
      target: [projectRoles.userId, projectRoles.projectId],
      set: { role: sql`excluded.role`, conditions: sql`excluded.conditions`, updatedAt: sql`now()` },
    });
}

export function createProjectRoleRepository(db: Database): ProjectRoleRepository {
  return {
    async listByUser(userId) {
      const rows = await db
        .select()
        .from(projectRoles)
        .where(eq(projectRoles.userId, userId))
        .orderBy(asc(projectRoles.projectId));
      return rows.map(toProjectRole);
    },
    async listByProject(projectId) {
      const rows = await db
        .select()
        .from(projectRoles)
        .where(eq(projectRoles.projectId, projectId))
        .orderBy(asc(projectRoles.userId));
      return rows.map(toProjectRole);
    },
    async replaceForUser(userId, roles) {
      checkProjectRoles(roles);
      return db.transaction(async tx => {
        const found = roles.length
          ? await tx
              .select({ id: projects.id })
              .from(projects)
              .where(
                inArray(
                  projects.id,
                  roles.map(role => role.projectId)
                )
              )
          : [];
        if (found.length !== roles.length)
          throw new AcornError("PROJECT_NOT_FOUND", "A project of the roles does not exist");
        await tx.delete(projectRoles).where(eq(projectRoles.userId, userId));
        if (roles.length > 0)
          await tx.insert(projectRoles).values(
            roles.map(role => ({
              userId,
              projectId: role.projectId,
              role: role.role,
              conditions: role.conditions ?? {},
            }))
          );
        const rows = await tx
          .select()
          .from(projectRoles)
          .where(eq(projectRoles.userId, userId))
          .orderBy(asc(projectRoles.projectId));
        return rows.map(toProjectRole);
      });
    },
  };
}

function toUser(row: AuthUserRow, membership: MembershipRow, roles: PrincipalProjectRole[]): User {
  return compact({
    id: row.id,
    email: row.email,
    name: row.name,
    emailVerified: row.emailVerified,
    image: opt(row.image),
    twoFactorEnabled: row.twoFactorEnabled === true,
    role: membership.role as OrganizationRole,
    projectRoles: roles,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function createUserRepository(db: Database): UserRepository {
  /** Project roles of the users on the organization's projects, by user. */
  const rolesByUser = async (orgId: string, userIds: string[]) => {
    const byUser = new Map<string, PrincipalProjectRole[]>();
    if (userIds.length === 0) return byUser;
    const rows = await db
      .select({ role: projectRoles })
      .from(projectRoles)
      .innerJoin(projects, eq(projects.id, projectRoles.projectId))
      .where(and(eq(projects.orgId, orgId), inArray(projectRoles.userId, userIds)))
      .orderBy(asc(projectRoles.projectId));
    for (const { role } of rows)
      byUser.set(role.userId, [...(byUser.get(role.userId) ?? []), toPrincipalProjectRole(role)]);
    return byUser;
  };
  const members = async (orgId: string, userId?: string) => {
    const rows = await db
      .select({ user: authUsers, membership: memberships })
      .from(memberships)
      .innerJoin(authUsers, eq(authUsers.id, memberships.userId))
      .where(and(eq(memberships.orgId, orgId), userId ? eq(memberships.userId, userId) : undefined))
      .orderBy(asc(authUsers.email));
    const roles = await rolesByUser(
      orgId,
      rows.map(row => row.user.id)
    );
    return rows.map(row => toUser(row.user, row.membership, roles.get(row.user.id) ?? []));
  };
  return {
    list: orgId => members(orgId),
    async get(orgId, userId) {
      const [user] = await members(orgId, userId);
      return user ?? null;
    },
    async grantsOf(userId, orgId) {
      const [membership] = await db
        .select({ role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)))
        .limit(1);
      if (!membership) return null;
      const roles = await rolesByUser(orgId, [userId]);
      return { roles: [membership.role as OrganizationRole], projectRoles: roles.get(userId) ?? [] };
    },
    async hasOwner() {
      const [row] = await db
        .select({ userId: memberships.userId })
        .from(memberships)
        .where(eq(memberships.role, "owner"))
        .limit(1);
      return row !== undefined;
    },
    async identity(userId) {
      const [row] = await db
        .select({
          user: authUsers,
          hasPasskey: sql<boolean>`exists (select 1 from ${authPasskeys} where ${authPasskeys.userId} = ${authUsers.id})`,
        })
        .from(authUsers)
        .where(eq(authUsers.id, userId))
        .limit(1);
      if (!row) return null;
      return {
        id: row.user.id,
        email: row.user.email,
        name: row.user.name,
        twoFactorEnabled: row.user.twoFactorEnabled === true,
        hasPasskey: row.hasPasskey,
      };
    },
  };
}

function toInvitationRecord(row: InvitationRow): InvitationRecord {
  return compact({
    id: row.id,
    email: row.email,
    orgId: row.orgId,
    role: row.role as OrganizationRole,
    projectRoles:
      fromJsonb(PROJECT_ROLE_LIST, row.projectRoles, { table: "invitations", column: "project_roles", id: row.id }) ??
      [],
    invitedBy: opt(row.invitedBy),
    expiresAt: row.expiresAt,
    acceptedAt: opt(row.acceptedAt),
    createdAt: row.createdAt,
    tokenHash: row.tokenHash,
  });
}

function toInvitation(row: InvitationRow): Invitation {
  const { tokenHash: _, ...invitation } = toInvitationRecord(row);
  return invitation;
}

export function createInvitationRepository(db: Database): InvitationRepository {
  return {
    async create(input) {
      checkProjectRoles(input.projectRoles);
      const token = generateSecret();
      const email = input.email.toLowerCase();
      const row = await db.transaction(async tx => {
        // Inviting again replaces the pending invitation, expired or not (one per address).
        await tx
          .delete(invitations)
          .where(and(eq(invitations.orgId, input.orgId), eq(invitations.email, email), isNull(invitations.acceptedAt)));
        const [inserted] = await tx
          .insert(invitations)
          .values({
            id: Bun.randomUUIDv7(),
            orgId: input.orgId,
            email,
            role: input.role,
            projectRoles: input.projectRoles,
            tokenHash: hashToken(token),
            invitedBy: input.invitedBy ?? null,
            expiresAt: sql`now() + ${`${input.ttlMs} milliseconds`}::interval`,
          })
          .returning();
        return inserted;
      });
      if (!row) throw new AcornError("INTERNAL_ERROR", "Invitation insert returned no row");
      return { token, invitation: toInvitation(row) };
    },

    async listPending(orgId) {
      const rows = await db
        .select()
        .from(invitations)
        .where(and(eq(invitations.orgId, orgId), isNull(invitations.acceptedAt)))
        .orderBy(desc(invitations.createdAt), desc(invitations.id));
      return rows.map(toInvitation);
    },

    async findByToken(token) {
      const [row] = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.tokenHash, hashToken(token)),
            isNull(invitations.acceptedAt),
            gt(invitations.expiresAt, sql`now()`)
          )
        )
        .limit(1);
      return row ? toInvitationRecord(row) : null;
    },

    async pendingFor(email) {
      const [row] = await db
        .select({ id: invitations.id })
        .from(invitations)
        .where(
          and(
            eq(invitations.email, email.toLowerCase()),
            isNull(invitations.acceptedAt),
            gt(invitations.expiresAt, sql`now()`)
          )
        )
        .limit(1);
      return row !== undefined;
    },

    accept(token, userId) {
      return db.transaction(async tx => {
        // One conditional update on the database clock: a used or expired token matches nothing.
        const [row] = await tx
          .update(invitations)
          .set({ acceptedAt: sql`now()`, acceptedBy: userId })
          .where(
            and(
              eq(invitations.tokenHash, hashToken(token)),
              isNull(invitations.acceptedAt),
              gt(invitations.expiresAt, sql`now()`)
            )
          )
          .returning();
        if (!row) return null;
        const invitation = toInvitationRecord(row);
        // An existing membership keeps its role (roles change through PATCH /users/:userId), except
        // `member`, which grants nothing: a self-registered member gets the invited role.
        await tx
          .insert(memberships)
          .values({ orgId: row.orgId, userId, role: row.role })
          .onConflictDoUpdate({
            target: [memberships.orgId, memberships.userId],
            set: { role: row.role, updatedAt: sql`now()` },
            setWhere: eq(memberships.role, "member"),
          });
        await grantProjectRoles(tx, userId, row.orgId, invitation.projectRoles);
        const { tokenHash: _, ...accepted } = invitation;
        return accepted;
      });
    },

    async revoke(orgId, invitationId) {
      const rows = await db
        .delete(invitations)
        .where(and(eq(invitations.id, invitationId), eq(invitations.orgId, orgId), isNull(invitations.acceptedAt)))
        .returning({ id: invitations.id });
      return rows.length > 0;
    },
  };
}

// Device codes of `acorn login` live in Better Auth's verification table, under their own prefix:
// the identifier holds the hash of the device code, the value a JSON document with the hash of
// the user code and the decision. Nothing in clear is stored.

const DEVICE_PREFIX = "acorn-device:";

const DeviceValueSchema = Type.Object({
  userCode: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  clientName: Type.Optional(Type.String({ maxLength: 100 })),
  decision: Type.Optional(
    Type.Union([
      Type.Object({
        status: Type.Literal("approved"),
        userId: Type.String({ minLength: 1 }),
        name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        scopes: Type.Array(ApiTokenScopeSchema, { minItems: 1 }),
        expiresAt: Type.Optional(Type.String()),
      }),
      Type.Object({ status: Type.Literal("denied") }),
    ])
  ),
});

function parseDeviceValue(value: string, id: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = undefined;
  }
  if (!Value.Check(DeviceValueSchema, parsed))
    throw new AcornError("INTERNAL_ERROR", `Invalid value in auth_verification row ${id}`);
  return parsed;
}

const identifier = (deviceCodeHash: string) => `${DEVICE_PREFIX}${deviceCodeHash}`;

export function createDeviceLoginRepository(db: Database): DeviceLoginRepository {
  return {
    async start(input) {
      await db
        .delete(authVerifications)
        .where(
          and(
            sql`${authVerifications.identifier} like ${`${DEVICE_PREFIX}%`}`,
            lt(authVerifications.expiresAt, sql`now()`)
          )
        );
      const value = JSON.stringify(compact({ userCode: input.userCodeHash, clientName: input.clientName }));
      const [row] = await db
        .insert(authVerifications)
        .values({
          identifier: identifier(input.deviceCodeHash),
          value,
          expiresAt: sql`now() + ${`${input.ttlMs} milliseconds`}::interval`,
        })
        .returning({ expiresAt: authVerifications.expiresAt });
      if (!row) throw new AcornError("INTERNAL_ERROR", "Device code insert returned no row");
      return row;
    },

    async inspect(userCodeHash) {
      const [row] = await db
        .select({
          id: authVerifications.id,
          value: authVerifications.value,
          createdAt: authVerifications.createdAt,
          expiresAt: authVerifications.expiresAt,
        })
        .from(authVerifications)
        .where(
          and(
            sql`${authVerifications.identifier} like ${`${DEVICE_PREFIX}%`}`,
            sql`${authVerifications.value}::jsonb ->> 'userCode' = ${userCodeHash}`,
            sql`${authVerifications.value}::jsonb -> 'decision' is null`,
            gt(authVerifications.expiresAt, sql`now()`)
          )
        )
        .limit(1);
      if (!row) return undefined;
      const { clientName } = parseDeviceValue(row.value, row.id);
      return compact({ clientName, createdAt: row.createdAt, expiresAt: row.expiresAt });
    },

    async decide(userCodeHash, decision) {
      // Pending (no decision yet) and unexpired, on the database clock; jsonb_set keeps the rest.
      const rows = await db
        .update(authVerifications)
        .set({
          value: sql`jsonb_set(${authVerifications.value}::jsonb, '{decision}', ${JSON.stringify(decision)}::text::jsonb)::text`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            sql`${authVerifications.identifier} like ${`${DEVICE_PREFIX}%`}`,
            sql`${authVerifications.value}::jsonb ->> 'userCode' = ${userCodeHash}`,
            sql`${authVerifications.value}::jsonb -> 'decision' is null`,
            gt(authVerifications.expiresAt, sql`now()`)
          )
        )
        .returning({ id: authVerifications.id });
      return rows.length > 0;
    },

    async poll(deviceCodeHash) {
      const [row] = await db
        .select({
          id: authVerifications.id,
          value: authVerifications.value,
          expired: sql<boolean>`${authVerifications.expiresAt} <= now()`,
        })
        .from(authVerifications)
        .where(eq(authVerifications.identifier, identifier(deviceCodeHash)))
        .limit(1);
      if (!row) return { status: "unknown" };
      if (row.expired) {
        await db.delete(authVerifications).where(eq(authVerifications.id, row.id));
        return { status: "expired" };
      }
      if (!parseDeviceValue(row.value, row.id).decision) return { status: "pending" };
      // The decision is consumed by one poll only: a concurrent poll finds no row.
      const [consumed] = await db
        .delete(authVerifications)
        .where(eq(authVerifications.id, row.id))
        .returning({ value: authVerifications.value });
      if (!consumed) return { status: "unknown" };
      const value = parseDeviceValue(consumed.value, row.id);
      const decision = value.decision;
      if (!decision) return { status: "unknown" };
      if (decision.status === "denied") return { status: "denied" };
      return compact({ ...decision, name: decision.name ?? value.clientName ?? "acorn login" });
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
  deviceLogins: DeviceLoginRepository;
}

export function createAuthRepositories(db: Database): AuthRepositories {
  return {
    organizations: createOrganizationRepository(db),
    memberships: createMembershipRepository(db),
    projectRoles: createProjectRoleRepository(db),
    users: createUserRepository(db),
    invitations: createInvitationRepository(db),
    apiTokens: createApiTokenRepository(db),
    deviceLogins: createDeviceLoginRepository(db),
  };
}
