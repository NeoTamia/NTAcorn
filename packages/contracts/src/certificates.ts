import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, HostnameSchema, IdSchema, type SecretRef } from "./common";
import { TlsStrategySchema } from "./edge";
import { CertificateFingerprintSchema } from "./servers";

// Manual TLS of M5 (spec M5 2, M5-L, rest of NTA-77): an uploaded PEM certificate, its chain and
// its key, checked at upload (the key matches, the host is covered, the dates are valid), stored
// encrypted, sent to the agent that writes it in the volume acorn-caddy mounts, and served through
// `tls <cert> <key>` labels (lot C). A daily job alerts at 30, 14, 7 and 1 days before expiry.

const strict = { additionalProperties: false } as const;
const Pem = Type.String({ minLength: 1, maxLength: 65_536 });

/** Days before `notAfter` at which the expiry alert goes out (M5-L), `manual` and `auto_*` alike. */
export const CERTIFICATE_EXPIRY_ALERT_DAYS = [30, 14, 7, 1] as const;

/**
 * `SecretRef.provider` of `DomainAttachment.manualCertificateRef`: its key is the id of the
 * ManualCertificate. The PEM never travels in a spec.
 */
export const MANUAL_CERTIFICATE_PROVIDER = "acorn-certificate";
export const manualCertificateRef = (certificateId: string): SecretRef => ({
  provider: MANUAL_CERTIFICATE_PROVIDER,
  key: certificateId,
});

/** Folder of the manual certificates in the edge's volume, as acorn-caddy mounts it. */
export const MANUAL_CERTIFICATE_DIR = "/data/acorn/certificates";
/** Files of a manual certificate on the edge: the full chain and the key, both mode 0600. */
export function manualCertificatePaths(certificateId: string): { certificate: string; key: string } {
  return {
    certificate: `${MANUAL_CERTIFICATE_DIR}/${certificateId}.crt`,
    key: `${MANUAL_CERTIFICATE_DIR}/${certificateId}.key`,
  };
}

/** A manual certificate of a domain, as the API returns it: never the key. */
export const ManualCertificateSchema = Type.Object(
  {
    id: IdSchema,
    domainId: IdSchema,
    /** Subject alternative names (DNS), lowercase. */
    hosts: Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { minItems: 1 }),
    subject: Type.String({ maxLength: 1000 }),
    issuer: Type.String({ maxLength: 1000 }),
    notBefore: DateTimeSchema,
    notAfter: DateTimeSchema,
    /** SHA-256 of the leaf certificate's DER, lowercase hex. */
    fingerprint: CertificateFingerprintSchema,
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type ManualCertificate = StaticDecode<typeof ManualCertificateSchema>;

/** An expiry alert a pass of the daily job sent (`certificate.expiring`), as the API returns it. */
export const CertificateExpiryAlertSchema = Type.Object(
  {
    domainId: IdSchema,
    host: HostnameSchema,
    /** The domain's effective TLS strategy: `manual`, or an `auto_*` one whose probe saw the expiry. */
    strategy: TlsStrategySchema,
    /** The threshold the alert claimed, one of CERTIFICATE_EXPIRY_ALERT_DAYS. */
    thresholdDays: Type.Integer({ minimum: 1 }),
    daysLeft: Type.Integer({ minimum: 0 }),
    notAfter: DateTimeSchema,
  },
  strict
);
export type CertificateExpiryAlert = StaticDecode<typeof CertificateExpiryAlertSchema>;

/**
 * POST /certificates/expiry-check (NTA-105): runs a pass of the daily expiry job now and answers
 * the alerts it sent. A threshold already alerted is not sent again, so a second run answers none.
 */
export const CertificateExpiryCheckSchema = Type.Object({ items: Type.Array(CertificateExpiryAlertSchema) }, strict);
export type CertificateExpiryCheck = StaticDecode<typeof CertificateExpiryCheckSchema>;

/**
 * PUT /domains/:domainId/certificate: replaces the domain's certificate. CERTIFICATE_INVALID when
 * a PEM does not parse, the key does not match, the domain host is not covered or the certificate
 * is not valid now.
 */
export const UploadManualCertificateSchema = Type.Object(
  { certificatePem: Pem, chainPem: Type.Optional(Pem), keyPem: Pem },
  strict
);
export type UploadManualCertificate = Static<typeof UploadManualCertificateSchema>;

/** Agent side (M5-L): PUT /v1/edge/certificates/:certificateId writes the files for acorn-caddy. */
export const AgentManualCertificateBodySchema = Type.Object(
  {
    /** Leaf then chain, PEM. */
    certificatePem: Pem,
    keyPem: Pem,
    /** The domains it serves, for the agent's log only. */
    hosts: Type.Array(HostnameSchema, { minItems: 1 }),
  },
  strict
);
export type AgentManualCertificateBody = Static<typeof AgentManualCertificateBodySchema>;
export const AgentCertificateParamsSchema = Type.Object({ certificateId: IdSchema }, strict);
