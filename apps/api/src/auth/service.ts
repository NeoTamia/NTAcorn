import {
  AcornError,
  type ApiTokenList,
  type ApproveDeviceLogin,
  type AuthConfig,
  type BootstrapOwner,
  type CreateApiToken,
  type CreateApiTokenResult,
  type CreateInvitation,
  type CreateInvitationResult,
  type CurrentPrincipal,
  type DeviceLogin,
  type DeviceLoginResult,
  type Invitation,
  type InvitationList,
  type InvitationPreview,
  type PollDeviceLogin,
  type Principal,
  type ProjectRoleList,
  type PutProjectRoles,
  type StartDeviceLogin,
  type UpdateUser,
  type User,
  type UserList,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

type Accepted = { status: "accepted" };

const notImplemented = (): never => {
  throw new AcornError("NOT_IMPLEMENTED", "Users and sign-in are not implemented yet");
};

/**
 * Users, invitations, personal API tokens, the `acorn login` device flow and the first owner
 * (spec M4 4.3, lot U). Skeleton of the foundation S6: only `me` answers, for principals without a
 * user (the static administrator token); the rest answers 501 until lot U implements it on Better
 * Auth and the auth repositories.
 */
export function createAuthService(dependencies: Pick<ControlPlaneDependencies, "repositories">) {
  const { repositories } = dependencies;
  return {
    /**
     * Public: `/api/v1/auth/*`, Better Auth's own routes (sessions, email and password, OAuth and
     * OIDC callbacks, TOTP, passkeys). Lot U puts Better Auth's `auth.handler` here.
     */
    handle: async (_request: Request): Promise<Response> => notImplemented(),
    /** Public: what the login page offers (providers, sign-up, bootstrap pending). */
    config: async (): Promise<AuthConfig> => notImplemented(),
    /** Public: the first user becomes owner with the one-time bootstrap token (ACORN_BOOTSTRAP_TOKEN_FILE). */
    bootstrap: async (_input: BootstrapOwner): Promise<User> => notImplemented(),

    /** The caller, its organization and, for a user, its account and roles. */
    async me(principal: Principal): Promise<CurrentPrincipal> {
      if (principal.userId) return notImplemented();
      const organization = principal.orgId
        ? await repositories.organizations.get(principal.orgId)
        : await repositories.organizations.getDefault();
      if (!organization) throw new AcornError("NOT_FOUND", "The organization of the caller is unknown");
      return { principal, organization };
    },
    users: async (_principal: Principal): Promise<UserList> => notImplemented(),
    user: async (_principal: Principal, _userId: string): Promise<User> => notImplemented(),
    /** The last owner cannot be demoted. */
    updateUser: async (_principal: Principal, _userId: string, _input: UpdateUser): Promise<User> => notImplemented(),
    /** Removes the membership (and the project roles); the last owner cannot go. */
    removeUser: async (_principal: Principal, _userId: string): Promise<Accepted> => notImplemented(),
    projectRoles: async (_principal: Principal, _userId: string): Promise<ProjectRoleList> => notImplemented(),
    putProjectRoles: async (
      _principal: Principal,
      _userId: string,
      _input: PutProjectRoles
    ): Promise<ProjectRoleList> => notImplemented(),

    invitations: async (_principal: Principal): Promise<InvitationList> => notImplemented(),
    /** Mails the link (SMTP, Mailpit in development) and returns it once. */
    invite: async (_principal: Principal, _input: CreateInvitation): Promise<CreateInvitationResult> =>
      notImplemented(),
    revokeInvitation: async (_principal: Principal, _invitationId: string): Promise<Accepted> => notImplemented(),
    /** Public: INVITATION_INVALID (410) for an unknown, expired or used token. */
    inspectInvitation: async (_token: string): Promise<InvitationPreview> => notImplemented(),
    /** Signed in with the invited address: the membership and project roles are created. */
    acceptInvitation: async (_principal: Principal, _token: string): Promise<Invitation> => notImplemented(),

    /** The caller's own tokens. */
    tokens: async (_principal: Principal): Promise<ApiTokenList> => notImplemented(),
    /** Scopes cannot exceed what the caller may do; the secret is returned once. */
    createToken: async (_principal: Principal, _input: CreateApiToken): Promise<CreateApiTokenResult> =>
      notImplemented(),
    revokeToken: async (_principal: Principal, _tokenId: string): Promise<Accepted> => notImplemented(),
    /** Public: `acorn login` asks for a device code. */
    startDeviceLogin: async (_input: StartDeviceLogin): Promise<DeviceLogin> => notImplemented(),
    /** Public: the CLI polls with its device code. TOKEN_EXPIRED once the code expired. */
    pollDeviceLogin: async (_input: PollDeviceLogin): Promise<DeviceLoginResult> => notImplemented(),
    /** Signed in: the UI approves or denies the user code for the caller. */
    approveDeviceLogin: async (_principal: Principal, _input: ApproveDeviceLogin): Promise<Accepted> =>
      notImplemented(),
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
