import {
  DEFAULT_TLS_STRATEGY,
  EdgeRouteSpecSchema,
  MANUAL_CERTIFICATE_PROVIDER,
  isDirectSubdomain,
  issue,
  manualCertificatePaths,
  pointer,
  schemaIssues,
  validateEdgeRoute,
  type DnsProvider,
  type DomainAttachment,
  type EdgeRouteSpec,
  type Issue,
  type ResolvedTlsContext,
  type TlsStrategy,
} from "@neotamia/ntacorn-contracts";
import { createHash } from "node:crypto";
import { INGRESS_NETWORK_LABEL, mergeCustomLabels, type MergedLabels, type SiteInfo } from "./custom-labels";

// Labels for caddy-docker-proxy per TLS strategy (spec 3.7). A site is one `caddy` or `caddy_<n>`
// label; caddy-docker-proxy merges sites with the same address across containers, which is how a
// resource joins the wildcard site declared on acorn-caddy.

/** Placeholder read by Caddy at runtime; the entrypoint exports it from a secret file. */
export const CLOUDFLARE_TOKEN_PLACEHOLDER = "{env.CLOUDFLARE_API_TOKEN}";
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
/** The user name becomes a label key segment: no dot, space or colon. */
const BASIC_AUTH_USER = /^[A-Za-z0-9_-]{1,64}$/;
/** The key of a manual certificate reference names files on the edge: only a certificate id. */
const CERTIFICATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EdgeSettings {
  /** DNS provider whose module and token acorn-caddy has. */
  dnsProvider: DnsProvider;
  /** Zones whose wildcard site is declared on acorn-caddy. */
  wildcardZones: readonly string[];
}

interface Site {
  addresses: string[];
  directives: [string, string][];
  shared: boolean;
}

/** Hosts of a wildcard zone, served through `handle` blocks inside the shared `*.<zone>` site. */
interface WildcardHandle {
  hosts: string[];
  body: [string, string][];
}

const isPlainHttp = (strategy: TlsStrategy): boolean => strategy === "off" || strategy === "platform_only";

function strategyOf(domain: DomainAttachment, route: EdgeRouteSpec, tls: ResolvedTlsContext): TlsStrategy {
  return tls.strategies[domain.host] ?? domain.tls ?? route.tlsDefault ?? DEFAULT_TLS_STRATEGY;
}

function checkStrategies(route: EdgeRouteSpec, tls: ResolvedTlsContext, settings: EdgeSettings): Issue[] {
  const issues: Issue[] = [];
  route.domains.forEach((domain, index) => {
    const path = pointer("domains", index, "tls");
    const strategy = strategyOf(domain, route, tls);
    if (strategy === "manual") {
      const ref = domain.manualCertificateRef;
      const refPath = pointer("domains", index, "manualCertificateRef");
      if (!ref) issues.push(issue(refPath, "VALIDATION_ERROR", "manual TLS requires an uploaded certificate"));
      else if (ref.provider !== MANUAL_CERTIFICATE_PROVIDER || !CERTIFICATE_ID.test(ref.key))
        issues.push(issue(refPath, "UNSUPPORTED", "acorn-caddy only serves certificates uploaded to NTAcorn"));
      return;
    }
    if (strategy !== "auto_dns01" && strategy !== "wildcard_dns01") return;
    if (tls.dnsProvider === "none") issues.push(issue(path, "VALIDATION_ERROR", `${strategy} requires a DNS provider`));
    else if (tls.dnsProvider !== settings.dnsProvider)
      issues.push(issue(path, "VALIDATION_ERROR", `acorn-caddy is not configured for ${tls.dnsProvider} DNS`));
    if (strategy !== "wildcard_dns01") return;
    const zone = tls.wildcardZone;
    if (!zone) issues.push(issue(path, "VALIDATION_ERROR", "wildcard_dns01 requires a wildcard zone"));
    else if (!settings.wildcardZones.includes(zone))
      issues.push(issue(path, "VALIDATION_ERROR", `The wildcard site *.${zone} is not declared on acorn-caddy`));
    else if (!isDirectSubdomain(domain.host, zone))
      issues.push(
        issue(pointer("domains", index, "host"), "VALIDATION_ERROR", `Host must be a direct subdomain of ${zone}`)
      );
  });
  return issues;
}

function checkBasicAuth(route: EdgeRouteSpec): Issue[] {
  if (!route.basicAuth) return [];
  const issues: Issue[] = [];
  if (!BASIC_AUTH_USER.test(route.basicAuth.user))
    issues.push(issue("/basicAuth/user", "VALIDATION_ERROR", "User must be letters, digits, '_' or '-'"));
  if (!BCRYPT_HASH.test(route.basicAuth.passwordHash))
    issues.push(issue("/basicAuth/passwordHash", "VALIDATION_ERROR", "Password must be a bcrypt hash"));
  return issues;
}

/** Schema, then cross-field rules with every strategy already resolved, then edge support. */
function routeIssues(route: EdgeRouteSpec, tls: ResolvedTlsContext, settings: EdgeSettings): Issue[] {
  const schema = schemaIssues(EdgeRouteSpecSchema, route);
  if (schema.length > 0) return schema;
  // Strategy rules need the resolved context, which validateEdgeRoute cannot take: it checks the
  // structure only (hosts, primary, redirects) and checkStrategies does the rest.
  const structural = validateEdgeRoute({
    ...route,
    domains: route.domains.map(domain => ({ ...domain, tls: "auto_http01" })),
  });
  return [...structural, ...checkStrategies(route, tls, settings), ...checkBasicAuth(route)];
}

function redirectValue(domain: DomainAttachment, route: EdgeRouteSpec, tls: ResolvedTlsContext): string {
  const target = route.domains.find(entry => entry.host === domain.redirectTo);
  const scheme = target && isPlainHttp(strategyOf(target, route, tls)) ? "http" : "https";
  const status = domain.redirectPermanent === false ? "302" : "permanent";
  return `${scheme}://${domain.redirectTo}{uri} ${status}`;
}

/** `tls <cert> <key>`: the files the agent wrote in the edge's certificate volume (M5-L). */
function manualTls(certificateId: string): string {
  const paths = manualCertificatePaths(certificateId);
  return `${paths.certificate} ${paths.key}`;
}

function buildSites(route: EdgeRouteSpec, tls: ResolvedTlsContext): Site[] {
  const upstream = `{{upstreams ${route.servicePort}}}`;
  const auth: [string, string][] = route.basicAuth
    ? [[`basic_auth.${route.basicAuth.user}`, route.basicAuth.passwordHash]]
    : [];
  const dns: [string, string][] = [["tls.dns", `${tls.dnsProvider} ${CLOUDFLARE_TOKEN_PLACEHOLDER}`]];
  const sites: Site[] = [];
  // Proxied hosts share a site per strategy; manual ones per certificate, since `tls` is per site.
  const proxied = new Map<string, Site>();
  const handles: WildcardHandle[] = [];
  let proxiedHandle: WildcardHandle | undefined;

  for (const domain of route.domains) {
    const strategy = strategyOf(domain, route, tls);
    const redirect: [string, string][] | undefined =
      domain.redirectTo === undefined ? undefined : [["redir", redirectValue(domain, route, tls)]];
    if (strategy === "wildcard_dns01") {
      if (redirect) handles.push({ hosts: [domain.host], body: redirect });
      else if (proxiedHandle) proxiedHandle.hosts.push(domain.host);
      else {
        proxiedHandle = { hosts: [domain.host], body: [["reverse_proxy", upstream], ...auth] };
        handles.push(proxiedHandle);
      }
      continue;
    }
    const address = isPlainHttp(strategy) ? `http://${domain.host}` : domain.host;
    const certificate = strategy === "manual" ? domain.manualCertificateRef?.key : undefined;
    const extra: [string, string][] =
      strategy === "auto_dns01" ? dns : certificate === undefined ? [] : [["tls", manualTls(certificate)]];
    if (redirect) {
      sites.push({ addresses: [address], directives: [...redirect, ...extra], shared: false });
      continue;
    }
    const group = certificate === undefined ? strategy : `${strategy}:${certificate}`;
    const site = proxied.get(group);
    if (site) site.addresses.push(address);
    else {
      const created: Site = {
        addresses: [address],
        directives: [["reverse_proxy", upstream], ...auth, ...extra],
        shared: false,
      };
      proxied.set(group, created);
      sites.push(created);
    }
  }

  if (handles.length > 0 && tls.wildcardZone) {
    // Matcher names are global to the merged site: derive them from a host, unique on the edge,
    // with a full SHA-256. A short hash could be made to collide by another tenant of the zone, and
    // caddy-docker-proxy then merges both matchers and both upstreams into one handle (NTA-117).
    // No `_` before the hash: caddy-docker-proxy reads a trailing `_<digits>` as an ordering index
    // and strips it, so an all-digit hash would rename the matcher and break the whole site.
    const directives: [string, string][] = [];
    handles.forEach((handle, index) => {
      const matcher = `@acorn-${createHash("sha256")
        .update(handle.hosts[0] ?? "")
        .digest("hex")}`;
      const name = handles.length === 1 ? "handle" : `handle_${index}`;
      directives.push([`${matcher}.host`, handle.hosts.join(" ")], [name, matcher]);
      for (const [key, value] of handle.body) directives.push([`${name}.${key}`, value]);
    });
    sites.push({ addresses: [`*.${tls.wildcardZone}`], directives, shared: true });
  }
  return sites;
}

export interface CaddyLabelPlan extends MergedLabels {
  issues: Issue[];
}

/** Every label of a route with its provenance, or the issues that prevent generating them. */
export function planCaddyLabels(
  route: EdgeRouteSpec,
  tls: ResolvedTlsContext,
  settings: EdgeSettings,
  ingressNetwork?: string
): CaddyLabelPlan {
  const issues = routeIssues(route, tls, settings);
  if (issues.length > 0) return { labels: {}, provenance: {}, issues };
  const sites = buildSites(route, tls);
  const generated: Record<string, string> = {};
  const infos: SiteInfo[] = sites.map((site, index) => {
    const prefix = sites.length === 1 ? "caddy" : `caddy_${index}`;
    generated[prefix] = site.addresses.join(", ");
    for (const [key, value] of site.directives) generated[`${prefix}.${key}`] = value;
    return { prefix, shared: site.shared };
  });
  if (ingressNetwork !== undefined) generated[INGRESS_NETWORK_LABEL] = ingressNetwork;
  const { merged, issues: customIssues } = mergeCustomLabels(generated, route.customLabels, infos);
  if (customIssues.length > 0) return { labels: {}, provenance: {}, issues: customIssues };
  const keys = Object.keys(merged.labels).toSorted();
  return {
    labels: Object.fromEntries(keys.map(key => [key, merged.labels[key] ?? ""])),
    provenance: Object.fromEntries(keys.map(key => [key, merged.provenance[key] ?? "generated"])),
    issues: [],
  };
}

/** Labels of the acorn-caddy container itself: one wildcard site per zone, with its DNS-01 issuer. */
export function edgeContainerLabels(settings: EdgeSettings): Record<string, string> {
  const labels: Record<string, string> = {};
  settings.wildcardZones.forEach((zone, index) => {
    labels[`caddy_${index}`] = `*.${zone}`;
    labels[`caddy_${index}.tls.dns`] = `${settings.dnsProvider} ${CLOUDFLARE_TOKEN_PLACEHOLDER}`;
  });
  return labels;
}
