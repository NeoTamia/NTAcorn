import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { InstanceSettingsViewSchema, UpdateInstanceSettingsSchema } from "@/api";
import { DEFAULT_INSTANCE_DEFAULTS } from "@/domain";
import {
  API_TOKEN_SCOPES,
  AUDIT_ACTIONS,
  ApiTokenSchema,
  ApiTokenSecretSchema,
  AuditActionSchema,
  AuditEventInputSchema,
  AuditEventListSchema,
  AuditQuerySchema,
  AuthzSubjectSchema,
  CAPABILITIES,
  CAPABILITY_SUBJECTS,
  CreateApiTokenResultSchema,
  CreateInvitationSchema,
  CurrentPrincipalSchema,
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_ORGANIZATION_SLUG,
  DeviceLoginResultSchema,
  DeviceLoginSchema,
  InvitationSchema,
  PutProjectRolesSchema,
  SUBJECT_TYPES,
  UserSchema,
  auditActor,
} from "@/auth";
import { IdSchema, SlugSchema } from "@/common";
import { ERROR_DETAILS } from "@/errors";
import { PrincipalSchema } from "@/ports";
import { LOCAL_SERVER_ID } from "@/servers";

const NOW = new Date("2026-12-26T10:00:00Z").toISOString();
const PROJECT_ID = "01a2b215-0000-7000-8000-000000000001";
const USER_ID = "01a2b215-0000-7000-8000-000000000002";
const SECRET = `acorn_pat_${"a".repeat(43)}`;

describe("capabilities and subjects (spec M4 2)", () => {
  test("every capability names known subjects, and read applies to all of them", () => {
    expect(Object.keys(CAPABILITY_SUBJECTS).toSorted()).toEqual([...CAPABILITIES].toSorted());
    for (const subjects of Object.values(CAPABILITY_SUBJECTS))
      for (const subject of subjects) expect(SUBJECT_TYPES).toContain(subject);
    expect(CAPABILITY_SUBJECTS.read).toEqual(SUBJECT_TYPES);
  });

  test("terminal is a capability on resources only (M4-E)", () => {
    expect(CAPABILITY_SUBJECTS.terminal).toEqual(["Resource"]);
  });

  test("an authorization subject carries the ABAC attributes", () => {
    const subject = {
      type: "Environment",
      id: PROJECT_ID,
      project: { id: PROJECT_ID, tags: ["prod"] },
      environment: { kind: "preview", serverId: LOCAL_SERVER_ID },
    };
    expect(Value.Check(AuthzSubjectSchema, subject)).toBe(true);
    expect(Value.Check(AuthzSubjectSchema, { ...subject, type: "Cluster" })).toBe(false);
    expect(Value.Check(AuthzSubjectSchema, { ...subject, environment: { kind: "staging" } })).toBe(false);
  });
});

describe("principal", () => {
  test("the M1 principal still validates", () => {
    expect(Value.Check(PrincipalSchema, { subject: "admin", kind: "admin", scopes: ["*"] })).toBe(true);
  });

  test("a user principal carries its roles and project roles", () => {
    const principal = {
      subject: USER_ID,
      kind: "user",
      orgId: DEFAULT_ORGANIZATION_ID,
      scopes: ["*"],
      userId: USER_ID,
      roles: ["member"],
      projectRoles: [{ projectId: PROJECT_ID, role: "deployer", conditions: { environmentKinds: ["preview"] } }],
    };
    expect(Value.Check(PrincipalSchema, principal)).toBe(true);
    expect(Value.Check(PrincipalSchema, { ...principal, roles: ["root"] })).toBe(false);
    expect(
      Value.Check(PrincipalSchema, { ...principal, projectRoles: [{ projectId: PROJECT_ID, role: "owner" }] })
    ).toBe(false);
    expect(
      Value.Check(PrincipalSchema, {
        ...principal,
        projectRoles: [{ projectId: PROJECT_ID, role: "deployer", conditions: { environmentKinds: [] } }],
      })
    ).toBe(false);
  });

  test("the audit actor keeps the identity, never the scopes nor the roles", () => {
    expect(
      auditActor({
        subject: USER_ID,
        kind: "user",
        scopes: ["*"],
        userId: USER_ID,
        roles: ["owner"],
        tokenId: PROJECT_ID,
      })
    ).toEqual({ subject: USER_ID, kind: "user", userId: USER_ID, tokenId: PROJECT_ID });
    expect(auditActor(null)).toEqual({ subject: "anonymous", kind: "anonymous" });
  });

  test("GET /users/me describes a static token without a user", () => {
    const me = {
      principal: { subject: "admin", kind: "admin", scopes: ["*"] },
      organization: { id: DEFAULT_ORGANIZATION_ID, slug: "default", name: "Default", createdAt: NOW, updatedAt: NOW },
    };
    expect(Value.Check(CurrentPrincipalSchema, me)).toBe(true);
  });
});

describe("organizations, users and invitations", () => {
  test("the default organization has a fixed id, distinct from the local server", () => {
    expect(Value.Check(IdSchema, DEFAULT_ORGANIZATION_ID)).toBe(true);
    expect(Value.Check(SlugSchema, DEFAULT_ORGANIZATION_SLUG)).toBe(true);
    expect(DEFAULT_ORGANIZATION_ID).not.toBe(LOCAL_SERVER_ID);
  });

  test("a user never carries its password or second factor secret", () => {
    const user = {
      id: USER_ID,
      email: "ada@example.com",
      name: "Ada",
      emailVerified: true,
      twoFactorEnabled: false,
      role: "admin",
      projectRoles: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(Value.Check(UserSchema, user)).toBe(true);
    expect(Value.Check(UserSchema, { ...user, password: "x" })).toBe(false);
    expect(Value.Check(UserSchema, { ...user, email: "not an email" })).toBe(false);
  });

  test("an invitation exposes no token hash", () => {
    const invitation = {
      id: PROJECT_ID,
      email: "ada@example.com",
      orgId: DEFAULT_ORGANIZATION_ID,
      role: "member",
      projectRoles: [{ projectId: PROJECT_ID, role: "viewer" }],
      expiresAt: NOW,
      createdAt: NOW,
    };
    expect(Value.Check(InvitationSchema, invitation)).toBe(true);
    expect(Value.Check(InvitationSchema, { ...invitation, tokenHash: "ab".repeat(32) })).toBe(false);
    expect(Value.Check(CreateInvitationSchema, { email: "ada@example.com", role: "member" })).toBe(true);
    expect(Value.Check(CreateInvitationSchema, { email: "ada@example.com", role: "deployer" })).toBe(false);
  });

  test("project roles are replaced as a whole", () => {
    expect(Value.Check(PutProjectRolesSchema, { items: [{ projectId: PROJECT_ID, role: "project_admin" }] })).toBe(
      true
    );
    expect(Value.Check(PutProjectRolesSchema, { items: [{ projectId: PROJECT_ID, role: "admin" }] })).toBe(false);
  });

  test("instance settings carry the sign-up rules, patched field by field", () => {
    const view = {
      instanceId: PROJECT_ID,
      baseDomain: "ntacorn.localhost",
      defaults: DEFAULT_INSTANCE_DEFAULTS,
      auth: { registrationEnabled: false, requireTwoFactorForAdmins: true },
      updatedAt: NOW,
    };
    expect(Value.Check(InstanceSettingsViewSchema, view)).toBe(true);
    expect(Value.Check(UpdateInstanceSettingsSchema, { auth: { registrationEnabled: true } })).toBe(true);
    expect(Value.Check(UpdateInstanceSettingsSchema, { auth: {} })).toBe(false);
  });
});

describe("API tokens (M4-C)", () => {
  const token = {
    id: PROJECT_ID,
    userId: USER_ID,
    name: "laptop",
    prefix: "acorn_pat_aaaaaaaa",
    scopes: ["*"],
    createdAt: NOW,
  };

  test("a secret is acorn_pat_ and 32 bytes of base64url", () => {
    expect(Value.Check(ApiTokenSecretSchema, SECRET)).toBe(true);
    expect(Value.Check(ApiTokenSecretSchema, `acorn_pat_${"a".repeat(42)}`)).toBe(false);
    expect(Value.Check(ApiTokenSecretSchema, `acorn_pak_${"a".repeat(43)}`)).toBe(false);
    expect(Value.Check(ApiTokenSecretSchema, `acorn_pat_${"+".repeat(43)}`)).toBe(false);
  });

  test("scopes are capabilities or *", () => {
    expect(API_TOKEN_SCOPES).toEqual(["*", ...CAPABILITIES]);
    expect(Value.Check(ApiTokenSchema, token)).toBe(true);
    expect(Value.Check(ApiTokenSchema, { ...token, scopes: ["deploy", "read"] })).toBe(true);
    expect(Value.Check(ApiTokenSchema, { ...token, scopes: [] })).toBe(false);
    expect(Value.Check(ApiTokenSchema, { ...token, scopes: ["sudo"] })).toBe(false);
    expect(Value.Check(ApiTokenSchema, { ...token, prefix: "ghp_aaaa" })).toBe(false);
    expect(Value.Check(ApiTokenSchema, { ...token, tokenHash: "ab".repeat(32) })).toBe(false);
  });

  test("the secret comes back once, with the created token", () => {
    expect(Value.Check(CreateApiTokenResultSchema, { token, secret: SECRET })).toBe(true);
  });

  test("the device flow polls until the code is approved", () => {
    expect(
      Value.Check(DeviceLoginSchema, {
        deviceCode: "d".repeat(43),
        userCode: "ABCD-1234",
        verificationUrl: "https://acorn.example.com/auth/device?code=ABCD-1234",
        expiresAt: NOW,
        interval: 5,
      })
    ).toBe(true);
    expect(Value.Check(DeviceLoginResultSchema, { status: "pending" })).toBe(true);
    expect(Value.Check(DeviceLoginResultSchema, { status: "approved", token, secret: SECRET })).toBe(true);
    expect(Value.Check(DeviceLoginResultSchema, { status: "approved" })).toBe(false);
  });
});

describe("audit log", () => {
  const event = {
    actor: { subject: USER_ID, kind: "user", userId: USER_ID },
    action: "deployment.created",
    target: { type: "Resource", id: PROJECT_ID },
    outcome: "success",
    ip: "127.0.0.1",
    data: { revision: 3, trigger: "manual", rollback: false, previous: null },
  };

  test("known actions have the documented shape", () => {
    for (const action of AUDIT_ACTIONS) expect(Value.Check(AuditActionSchema, action)).toBe(true);
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
    expect(Value.Check(AuditActionSchema, "Deploy")).toBe(false);
    expect(Value.Check(AuditActionSchema, "deployment")).toBe(false);
  });

  test("data holds scalars only, so a nested document cannot smuggle a body in", () => {
    expect(Value.Check(AuditEventInputSchema, event)).toBe(true);
    expect(Value.Check(AuditEventInputSchema, { ...event, data: { body: { password: "x" } } })).toBe(false);
    expect(Value.Check(AuditEventInputSchema, { ...event, outcome: "ok" })).toBe(false);
  });

  test("lists page by event id", () => {
    expect(Value.Check(AuditEventListSchema, { items: [{ ...event, id: PROJECT_ID, at: NOW }] })).toBe(true);
    expect(Value.Check(AuditQuerySchema, { limit: 50, before: PROJECT_ID, outcome: "denied" })).toBe(true);
    expect(Value.Check(AuditQuerySchema, { limit: 501 })).toBe(false);
  });

  test("filters by time with ISO 8601 bounds", () => {
    expect(Value.Check(AuditQuerySchema, { from: "2026-12-26T00:00:00.000Z", to: "2026-12-27T00:00:00Z" })).toBe(true);
    expect(Value.Check(AuditQuerySchema, { from: "yesterday" })).toBe(false);
  });
});

describe("M4 error codes", () => {
  test.each([
    ["UNAUTHENTICATED", 401],
    ["FORBIDDEN", 403],
    ["REGISTRATION_DISABLED", 403],
    ["INVITATION_INVALID", 410],
    ["TWO_FACTOR_REQUIRED", 401],
    ["TOKEN_EXPIRED", 401],
    ["RATE_LIMITED", 429],
  ] as const)("%s answers %d", (code, status) => {
    expect(ERROR_DETAILS[code].status).toBe(status);
  });
});
