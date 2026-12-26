import {
  AuthConfigSchema,
  BootstrapOwnerSchema,
  DeviceLoginResultSchema,
  DeviceLoginSchema,
  InvitationPreviewSchema,
  InvitationTokenBodySchema,
  PollDeviceLoginSchema,
  StartDeviceLoginSchema,
  UserSchema,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { invitationResponses, responses } from "../routes/responses";
import type { AuthService } from "./service";

/**
 * Public routes of the authentication (spec M4 4.3, lot U), registered before the 401 guard:
 * - `/auth/*`: Better Auth (sessions, email and password, OAuth, OIDC, TOTP, passkeys); answers
 *   501 until lot U mounts its handler with `basePath: "/api/v1/auth"`;
 * - `/auth-config` and `/bootstrap` for the login and first-owner pages;
 * - the invitation preview and the CLI side of the device flow, authenticated by their token.
 */
export function authRoutes({ auth }: { auth: AuthService }) {
  return (
    new Elysia({ name: "api-v1-auth" })
      // The body stays unread: Better Auth parses the request itself.
      .all("/auth/*", { parse: "none", response: responses({}) }, ({ request }) => auth.handle(request))
      .get("/auth-config", { response: responses({ 200: AuthConfigSchema }) }, () => auth.config())
      .post(
        "/bootstrap",
        { body: BootstrapOwnerSchema, response: responses({ 201: UserSchema }) },
        async ({ body, status }) => status(201, await auth.bootstrap(body))
      )
      .post(
        "/invitations/inspect",
        { body: InvitationTokenBodySchema, response: invitationResponses({ 200: InvitationPreviewSchema }) },
        ({ body }) => auth.inspectInvitation(body.token)
      )
      .post(
        "/tokens/device",
        { body: StartDeviceLoginSchema, response: responses({ 201: DeviceLoginSchema }) },
        async ({ body, status }) => status(201, await auth.startDeviceLogin(body))
      )
      .post(
        "/tokens/device/token",
        { body: PollDeviceLoginSchema, response: responses({ 200: DeviceLoginResultSchema }) },
        ({ body }) => auth.pollDeviceLogin(body)
      )
  );
}
