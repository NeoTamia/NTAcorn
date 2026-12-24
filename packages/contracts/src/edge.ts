import { Type, type Static } from "typebox";
import { HostnameSchema, SecretRefSchema, TimestampStringSchema, issue, pointer, type Issue } from "./common";
import { isHostname } from "./formats";

// TLS strategies and domain attachments (NTA-77, NTA-78), translated to TypeBox.

export const TLS_STRATEGIES = [
  "auto_http01",
  "auto_dns01",
  "wildcard_dns01",
  "manual",
  "off",
  "platform_only",
] as const;
export const TlsStrategySchema = Type.Enum(TLS_STRATEGIES);
export type TlsStrategy = Static<typeof TlsStrategySchema>;

/** Strategy used when no level sets one. On `*.localhost` hosts Caddy issues from its internal CA. */
export const DEFAULT_TLS_STRATEGY: TlsStrategy = "auto_http01";

export const DnsProviderSchema = Type.Enum(["cloudflare", "none"]);
export type DnsProvider = Static<typeof DnsProviderSchema>;

export const TlsDefaultsSchema = Type.Object(
  {
    strategy: TlsStrategySchema,
    /** Required (and not "none") for auto_dns01 and wildcard_dns01. */
    dnsProvider: Type.Optional(DnsProviderSchema),
    /** Zone covered by wildcard_dns01, for example "client.neotamia.re". */
    wildcardZone: Type.Optional(HostnameSchema),
  },
  { additionalProperties: false }
);
export type TlsDefaults = Static<typeof TlsDefaultsSchema>;

export const DomainOriginSchema = Type.Enum(["platform", "custom"]);
export type DomainOrigin = Static<typeof DomainOriginSchema>;

export const DomainAttachmentSchema = Type.Object(
  {
    host: HostnameSchema,
    /** Generated platform hostname or customer domain. */
    origin: DomainOriginSchema,
    primary: Type.Optional(Type.Boolean()),
    /** Absent: inherited (environment, project, instance). */
    tls: Type.Optional(TlsStrategySchema),
    redirectTo: Type.Optional(HostnameSchema),
    redirectPermanent: Type.Optional(Type.Boolean({ default: true })),
    /** Required when the effective strategy is "manual". Never the PEM itself. */
    manualCertificateRef: Type.Optional(SecretRefSchema),
  },
  { additionalProperties: false }
);
export type DomainAttachment = Static<typeof DomainAttachmentSchema>;

export const BasicAuthSchema = Type.Object(
  {
    user: Type.String({ minLength: 1, maxLength: 128, pattern: "^[^\\s:]+$" }),
    /** bcrypt hash, never the clear password. */
    passwordHash: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false }
);
export type BasicAuth = Static<typeof BasicAuthSchema>;

export const EdgeRouteSpecSchema = Type.Object(
  {
    domains: Type.Array(DomainAttachmentSchema, { minItems: 1, maxItems: 50 }),
    /** Strategy resolved from environment, project and instance for domains without their own. */
    tlsDefault: Type.Optional(TlsStrategySchema),
    servicePort: Type.Integer({ minimum: 1, maximum: 65535 }),
    basicAuth: Type.Optional(BasicAuthSchema),
    customLabels: Type.Optional(Type.Record(Type.String(), Type.String())),
  },
  { additionalProperties: false }
);
export type EdgeRouteSpec = Static<typeof EdgeRouteSpecSchema>;

export const CertificateStatusSchema = Type.Enum(["pending", "valid", "expired", "error"]);
export type CertificateStatus = Static<typeof CertificateStatusSchema>;

export const CertificateMetaSchema = Type.Object(
  {
    host: HostnameSchema,
    issuer: Type.String(),
    notBefore: TimestampStringSchema,
    notAfter: TimestampStringSchema,
    status: CertificateStatusSchema,
    strategy: TlsStrategySchema,
    errorMessage: Type.Optional(Type.String()),
  },
  { additionalProperties: false }
);
export type CertificateMeta = Static<typeof CertificateMetaSchema>;

/** TLS defaults from the most specific level to the most general. */
export interface TlsResolutionContext {
  environment?: TlsDefaults | undefined;
  project?: TlsDefaults | undefined;
  instance?: TlsDefaults | undefined;
}

/** Everything an edge labeler needs, already resolved: no inheritance left to compute. */
export interface ResolvedTlsContext {
  /** Effective strategy per host of the route. */
  strategies: Record<string, TlsStrategy>;
  dnsProvider: DnsProvider;
  wildcardZone?: string | undefined;
}

/** Domain, then environment, then project, then instance, then DEFAULT_TLS_STRATEGY. */
export function resolveTlsStrategy(
  domain: Pick<DomainAttachment, "tls">,
  environment?: TlsDefaults,
  project?: TlsDefaults,
  instance?: TlsDefaults
): TlsStrategy {
  return domain.tls ?? environment?.strategy ?? project?.strategy ?? instance?.strategy ?? DEFAULT_TLS_STRATEGY;
}

function firstDefined<K extends keyof TlsDefaults>(key: K, context: TlsResolutionContext): TlsDefaults[K] | undefined {
  return context.environment?.[key] ?? context.project?.[key] ?? context.instance?.[key];
}

/** Resolves the strategy of every host and the DNS settings of a route. */
export function resolveTlsContext(route: EdgeRouteSpec, context: TlsResolutionContext): ResolvedTlsContext {
  const strategies: Record<string, TlsStrategy> = {};
  for (const domain of route.domains) {
    strategies[domain.host] =
      domain.tls ??
      route.tlsDefault ??
      resolveTlsStrategy(domain, context.environment, context.project, context.instance);
  }
  return {
    strategies,
    dnsProvider: firstDefined("dnsProvider", context) ?? "none",
    wildcardZone: firstDefined("wildcardZone", context),
  };
}

/** The primary domain, else the platform one, else the first. */
export function getPrimaryHost(route: Pick<EdgeRouteSpec, "domains">): string {
  const domain =
    route.domains.find(entry => entry.primary) ??
    route.domains.find(entry => entry.origin === "platform") ??
    route.domains[0];
  if (!domain) throw new Error("An edge route has at least one domain");
  return domain.host;
}

/** I9: a redirect targets another host of the same route that does not redirect itself (one hop). */
export function validateRedirects(route: Pick<EdgeRouteSpec, "domains">): Issue[] {
  const byHost = new Map(route.domains.map(domain => [domain.host, domain]));
  const issues: Issue[] = [];
  route.domains.forEach((domain, index) => {
    if (domain.redirectTo === undefined) return;
    const path = pointer("domains", index, "redirectTo");
    const target = byHost.get(domain.redirectTo);
    if (domain.redirectTo === domain.host)
      issues.push(issue(path, "REDIRECT_INVALID", "A domain cannot redirect to itself"));
    else if (!target)
      issues.push(issue(path, "REDIRECT_INVALID", "Redirect target must be a host of the same resource"));
    else if (target.redirectTo !== undefined)
      issues.push(issue(path, "REDIRECT_INVALID", "Redirect target redirects too: chains and loops are not allowed"));
  });
  return issues;
}

/** True when `host` is exactly one label below `zone` (a wildcard certificate covers one label). */
export function isDirectSubdomain(host: string, zone: string): boolean {
  if (!host.endsWith(`.${zone}`)) return false;
  const label = host.slice(0, -zone.length - 1);
  return label.length > 0 && !label.includes(".");
}

/** Cross-field rules of a route (NTA-78). A route is valid when Value.Check passes and this is empty. */
export function validateEdgeRoute(route: EdgeRouteSpec, context: TlsResolutionContext = {}): Issue[] {
  const issues: Issue[] = [];
  const resolved = resolveTlsContext(route, context);
  const seen = new Set<string>();
  let primaries = 0;
  route.domains.forEach((domain, index) => {
    const path = pointer("domains", index);
    if (domain.host.includes("*"))
      issues.push(issue(`${path}/host`, "VALIDATION_ERROR", "Wildcard hosts are not allowed"));
    else if (!isHostname(domain.host))
      issues.push(issue(`${path}/host`, "VALIDATION_ERROR", "Host must be a lowercase FQDN"));
    if (seen.has(domain.host)) issues.push(issue(`${path}/host`, "DOMAIN_TAKEN", "Duplicate host in the route"));
    seen.add(domain.host);
    if (domain.primary) primaries += 1;
    const strategy = resolved.strategies[domain.host] ?? DEFAULT_TLS_STRATEGY;
    if ((strategy === "auto_dns01" || strategy === "wildcard_dns01") && resolved.dnsProvider === "none")
      issues.push(issue(`${path}/tls`, "VALIDATION_ERROR", `${strategy} requires a DNS provider`));
    if (strategy === "wildcard_dns01") {
      if (!resolved.wildcardZone)
        issues.push(issue(`${path}/tls`, "VALIDATION_ERROR", "wildcard_dns01 requires a wildcard zone"));
      else if (!isDirectSubdomain(domain.host, resolved.wildcardZone))
        issues.push(
          issue(`${path}/host`, "VALIDATION_ERROR", `Host must be a direct subdomain of ${resolved.wildcardZone}`)
        );
    }
    if (strategy === "manual" && !domain.manualCertificateRef)
      issues.push(
        issue(`${path}/manualCertificateRef`, "VALIDATION_ERROR", "manual TLS requires a certificate reference")
      );
  });
  if (primaries > 1) issues.push(issue("/domains", "PRIMARY_DOMAIN_CONFLICT", "At most one domain can be primary"));
  issues.push(...validateRedirects(route));
  return issues;
}
