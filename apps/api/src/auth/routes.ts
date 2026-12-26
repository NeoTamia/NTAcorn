import {
  ApiProblemSchema,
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
import { clientAddress } from "./rate-limit";
import type { AuthService } from "./service";

/** The public routes that count attempts per client answer 429 (RATE_LIMITED) past their limit. */
const limitedResponses = <const Success extends Record<number, unknown>>(success: Success) => ({
  ...responses(success),
  429: ApiProblemSchema,
});

/** The socket address of the request, when the server knows it (not under app.handle in tests). */
type Server = { requestIP(request: Request): { address: string } | null } | null;
const addressOf = (request: Request, server: Server) => clientAddress(request, server?.requestIP(request)?.address);

/**
 * Public routes of the authentication (spec M4 4.3, lot U), registered before the 401 guard:
 * - `/auth/*`: Better Auth (sessions, email and password, OAuth, OIDC, TOTP, passkeys), with
 *   `basePath: "/api/v1/auth"`; UNSUPPORTED (422) without BETTER_AUTH_SECRET;
 * - `/auth-config` and `/bootstrap` for the login and first-owner pages;
 * - the invitation preview and the CLI side of the device flow, authenticated by their token.
 */
export function authRoutes({ auth }: { auth: AuthService }) {
  return (
    new Elysia({ name: "api-v1-auth" })
      // The body stays unread: Better Auth parses the request itself.
      .all("/auth/*", { parse: "none", response: responses({}) }, ({ request, server }) =>
        auth.handle(request, server?.requestIP(request)?.address)
      )
      .get("/auth-config", { response: responses({ 200: AuthConfigSchema }) }, () => auth.config())
      .post(
        "/bootstrap",
        { body: BootstrapOwnerSchema, response: limitedResponses({ 201: UserSchema }) },
        async ({ body, request, server, status }) => status(201, await auth.bootstrap(body, addressOf(request, server)))
      )
      .post(
        "/invitations/inspect",
        { body: InvitationTokenBodySchema, response: invitationResponses({ 200: InvitationPreviewSchema }) },
        ({ body }) => auth.inspectInvitation(body.token)
      )
      .post(
        "/tokens/device",
        { body: StartDeviceLoginSchema, response: limitedResponses({ 201: DeviceLoginSchema }) },
        async ({ body, request, server, status }) =>
          status(201, await auth.startDeviceLogin(body, addressOf(request, server)))
      )
      .post(
        "/tokens/device/token",
        { body: PollDeviceLoginSchema, response: limitedResponses({ 200: DeviceLoginResultSchema }) },
        ({ body, request, server }) => auth.pollDeviceLogin(body, addressOf(request, server))
      )
  );
}
