import {
  AcceptedSchema,
  CreateSecretProviderBindingSchema,
  CreateSecretProviderSchema,
  DeploymentParamsSchema,
  DeploymentSecretVersionListSchema,
  SecretProviderBindingListSchema,
  SecretProviderBindingParamsSchema,
  SecretProviderBindingSchema,
  SecretProviderConfigSchema,
  SecretProviderListSchema,
  SecretProviderParamsSchema,
  SecretProviderTestResultSchema,
  UpdateSecretProviderSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { SecretService } from "./service";

/** Secret providers and frozen secrets (lot AA, spec M5 2). Behind the guard of routes/v1.ts. */
export function secretRoutes({ authenticator, secrets }: { authenticator: Authenticator; secrets: SecretService }) {
  return new Elysia({ name: "api-v1-secrets" })
    .use(principalPlugin(authenticator))
    .get("/secret-providers", { response: responses({ 200: SecretProviderListSchema }) }, ({ principal }) =>
      secrets.list(requirePrincipal(principal))
    )
    .post(
      "/secret-providers",
      { body: CreateSecretProviderSchema, response: responses({ 201: SecretProviderConfigSchema }) },
      async ({ principal, body, status }) => status(201, await secrets.create(requirePrincipal(principal), body))
    )
    .get(
      "/secret-providers/:providerId",
      { params: SecretProviderParamsSchema, response: responses({ 200: SecretProviderConfigSchema }) },
      ({ principal, params }) => secrets.get(requirePrincipal(principal), params.providerId)
    )
    .patch(
      "/secret-providers/:providerId",
      {
        params: SecretProviderParamsSchema,
        body: UpdateSecretProviderSchema,
        response: responses({ 200: SecretProviderConfigSchema }),
      },
      ({ principal, params, body }) => secrets.update(requirePrincipal(principal), params.providerId, body)
    )
    .delete(
      "/secret-providers/:providerId",
      { params: SecretProviderParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, params, status }) =>
        status(202, await secrets.remove(requirePrincipal(principal), params.providerId))
    )
    .post(
      "/secret-providers/:providerId/test",
      { params: SecretProviderParamsSchema, response: responses({ 200: SecretProviderTestResultSchema }) },
      ({ principal, params }) => secrets.test(requirePrincipal(principal), params.providerId)
    )
    .get(
      "/secret-providers/:providerId/bindings",
      { params: SecretProviderParamsSchema, response: responses({ 200: SecretProviderBindingListSchema }) },
      ({ principal, params }) => secrets.bindings(requirePrincipal(principal), params.providerId)
    )
    .post(
      "/secret-providers/:providerId/bindings",
      {
        params: SecretProviderParamsSchema,
        body: CreateSecretProviderBindingSchema,
        response: responses({ 201: SecretProviderBindingSchema }),
      },
      async ({ principal, params, body, status }) =>
        status(201, await secrets.bind(requirePrincipal(principal), params.providerId, body))
    )
    .delete(
      "/secret-providers/:providerId/bindings/:bindingId",
      { params: SecretProviderBindingParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, params, status }) =>
        status(202, await secrets.unbind(requirePrincipal(principal), params.providerId, params.bindingId))
    )
    .get(
      "/deployments/:deploymentId/secrets",
      { params: DeploymentParamsSchema, response: responses({ 200: DeploymentSecretVersionListSchema }) },
      ({ params }) => secrets.deploymentSecrets(params.deploymentId)
    );
}
