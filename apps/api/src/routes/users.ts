import {
  AcceptedSchema,
  CreateInvitationResultSchema,
  CreateInvitationSchema,
  CurrentPrincipalSchema,
  InvitationListSchema,
  InvitationParamsSchema,
  InvitationSchema,
  InvitationTokenBodySchema,
  ProjectRoleListSchema,
  PutProjectRolesSchema,
  UpdateUserSchema,
  UserListSchema,
  UserParamsSchema,
  UserSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import type { AuthService } from "../auth/service";
import { invitationResponses, responses } from "./responses";

/**
 * Users of the organization, their roles and the invitations (spec M4 4.3, lot U). Behind the 401
 * guard of routes/v1.ts; the public invitation preview is in auth/routes.ts.
 */
export function userRoutes({ authenticator, auth }: { authenticator: Authenticator; auth: AuthService }) {
  return (
    new Elysia({ name: "api-v1-users" })
      .use(principalPlugin(authenticator))
      .get("/users/me", { response: responses({ 200: CurrentPrincipalSchema }) }, ({ principal }) =>
        auth.me(requirePrincipal(principal))
      )
      .get("/users", { response: responses({ 200: UserListSchema }) }, ({ principal }) =>
        auth.users(requirePrincipal(principal))
      )
      .get(
        "/users/:userId",
        { params: UserParamsSchema, response: responses({ 200: UserSchema }) },
        ({ principal, params }) => auth.user(requirePrincipal(principal), params.userId)
      )
      .patch(
        "/users/:userId",
        { params: UserParamsSchema, body: UpdateUserSchema, response: responses({ 200: UserSchema }) },
        ({ principal, params, body }) => auth.updateUser(requirePrincipal(principal), params.userId, body)
      )
      .delete(
        "/users/:userId",
        { params: UserParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ principal, params, status }) =>
          status(202, await auth.removeUser(requirePrincipal(principal), params.userId))
      )
      .get(
        "/users/:userId/project-roles",
        { params: UserParamsSchema, response: responses({ 200: ProjectRoleListSchema }) },
        ({ principal, params }) => auth.projectRoles(requirePrincipal(principal), params.userId)
      )
      .put(
        "/users/:userId/project-roles",
        { params: UserParamsSchema, body: PutProjectRolesSchema, response: responses({ 200: ProjectRoleListSchema }) },
        ({ principal, params, body }) => auth.putProjectRoles(requirePrincipal(principal), params.userId, body)
      )

      // Invitations: the link is mailed and returned once at creation.
      .get("/invitations", { response: responses({ 200: InvitationListSchema }) }, ({ principal }) =>
        auth.invitations(requirePrincipal(principal))
      )
      .post(
        "/invitations",
        { body: CreateInvitationSchema, response: responses({ 201: CreateInvitationResultSchema }) },
        async ({ principal, body, status }) => status(201, await auth.invite(requirePrincipal(principal), body))
      )
      .post(
        "/invitations/accept",
        { body: InvitationTokenBodySchema, response: invitationResponses({ 200: InvitationSchema }) },
        ({ principal, body }) => auth.acceptInvitation(requirePrincipal(principal), body.token)
      )
      .delete(
        "/invitations/:invitationId",
        { params: InvitationParamsSchema, response: responses({ 202: AcceptedSchema }) },
        async ({ principal, params, status }) =>
          status(202, await auth.revokeInvitation(requirePrincipal(principal), params.invitationId))
      )
  );
}
