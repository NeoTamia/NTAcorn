import {
  AcceptedSchema,
  ApiTokenListSchema,
  ApiTokenParamsSchema,
  ApproveDeviceLoginSchema,
  CreateApiTokenResultSchema,
  CreateApiTokenSchema,
  DeviceLoginRequestSchema,
  InspectDeviceLoginSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import type { AuthService } from "../auth/service";
import { responses } from "./responses";

/**
 * Personal API tokens of the caller (M4-C, lot U), and the UI side of the `acorn login` device
 * flow. The CLI side (`/tokens/device`, `/tokens/device/token`) is public, in auth/routes.ts.
 */
export function tokenRoutes({ authenticator, auth }: { authenticator: Authenticator; auth: AuthService }) {
  return new Elysia({ name: "api-v1-tokens" })
    .use(principalPlugin(authenticator))
    .get("/tokens", { response: responses({ 200: ApiTokenListSchema }) }, ({ principal }) =>
      auth.tokens(requirePrincipal(principal))
    )
    .post(
      "/tokens",
      { body: CreateApiTokenSchema, response: responses({ 201: CreateApiTokenResultSchema }) },
      async ({ principal, body, status }) => status(201, await auth.createToken(requirePrincipal(principal), body))
    )
    .delete(
      "/tokens/:tokenId",
      { params: ApiTokenParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, params, status }) =>
        status(202, await auth.revokeToken(requirePrincipal(principal), params.tokenId))
    )
    .post(
      "/tokens/device/inspect",
      { body: InspectDeviceLoginSchema, response: responses({ 200: DeviceLoginRequestSchema }) },
      ({ principal, body }) => auth.inspectDeviceLogin(requirePrincipal(principal), body)
    )
    .post(
      "/tokens/device/approve",
      { body: ApproveDeviceLoginSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, body, status }) =>
        status(202, await auth.approveDeviceLogin(requirePrincipal(principal), body))
    );
}
