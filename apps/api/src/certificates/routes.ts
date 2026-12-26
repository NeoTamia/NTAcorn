import {
  AcceptedSchema,
  CertificateExpiryCheckSchema,
  DomainParamsSchema,
  ManualCertificateSchema,
  UploadManualCertificateSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { CertificateService } from "./service";

/**
 * The manual certificate of a domain (lot AE, M5-L), and the expiry job run on demand (NTA-105).
 * Behind the guard of routes/v1.ts.
 */
export function certificateRoutes({
  authenticator,
  certificates,
}: {
  authenticator: Authenticator;
  certificates: CertificateService;
}) {
  return new Elysia({ name: "api-v1-certificates" })
    .use(principalPlugin(authenticator))
    .get(
      "/domains/:domainId/certificate",
      { params: DomainParamsSchema, response: responses({ 200: ManualCertificateSchema }) },
      ({ principal, params }) => certificates.get(requirePrincipal(principal), params.domainId)
    )
    .put(
      "/domains/:domainId/certificate",
      {
        params: DomainParamsSchema,
        body: UploadManualCertificateSchema,
        response: responses({ 200: ManualCertificateSchema }),
      },
      ({ principal, params, body }) => certificates.upload(requirePrincipal(principal), params.domainId, body)
    )
    .delete(
      "/domains/:domainId/certificate",
      { params: DomainParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, params, status }) =>
        status(202, await certificates.remove(requirePrincipal(principal), params.domainId))
    )
    .post(
      "/certificates/expiry-check",
      { response: responses({ 200: CertificateExpiryCheckSchema }) },
      ({ principal }) => certificates.checkExpiry(requirePrincipal(principal))
    );
}
