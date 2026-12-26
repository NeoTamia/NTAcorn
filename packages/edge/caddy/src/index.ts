// Public API of @neotamia/ntacorn-edge-caddy (lot C): Caddy (caddy-docker-proxy) labels per TLS
// strategy (spec 3.7) and the EdgeProvider. Pure: never calls Docker. The certificate prober (lot K,
// M2-G) is the only part that opens connections: TLS handshakes with the edge's HTTPS listener.
import {
  DEFAULT_EDGE_CONTAINER,
  PLATFORM_NETWORK,
  err,
  isHostname,
  ok,
  resolveTlsContext,
  type DnsProvider,
  type EdgeLabelInput,
  type EdgeProvider,
  type EdgeRouteSpec,
  type ResolvedTlsContext,
} from "@neotamia/ntacorn-contracts";
import { edgeContainerLabels, planCaddyLabels, type CaddyLabelPlan, type EdgeSettings } from "./labels";

export { isReservedEdgeKey, isUnsafeEdgeKey, type CaddyLabelSource } from "./custom-labels";
export { CLOUDFLARE_TOKEN_PLACEHOLDER, type CaddyLabelPlan } from "./labels";
export { createCertificateProber, type CertificateProber, type CertificateProberOptions } from "./probe";

export interface CaddyEdgeOptions {
  /** Default "acorn-caddy". */
  containerName?: string | undefined;
  /** DNS provider configured on acorn-caddy, for the DNS-01 strategies. Default "none". */
  dnsProvider?: DnsProvider | undefined;
  /** Zones whose wildcard site is declared on acorn-caddy (wildcard_dns01). */
  wildcardZones?: string[] | undefined;
  /** Default "acorn-platform". */
  platformNetwork?: string | undefined;
}

export interface CaddyEdge extends EdgeProvider {
  readonly kind: "caddy";
  readonly platformNetwork: string;
  /** labelsFor with the provenance of every label (generated, user, user-override). */
  explainLabels(input: EdgeLabelInput): CaddyLabelPlan;
  /** Labels acorn-caddy itself carries: the wildcard sites and their DNS-01 issuer. */
  containerLabels(): Record<string, string>;
}

function settingsFrom(options: CaddyEdgeOptions): EdgeSettings {
  const dnsProvider = options.dnsProvider ?? "none";
  const wildcardZones = [...(options.wildcardZones ?? [])];
  for (const zone of wildcardZones)
    if (!isHostname(zone)) throw new Error(`Invalid wildcard zone for acorn-caddy: ${zone}`);
  if (wildcardZones.length > 0 && dnsProvider === "none")
    throw new Error("Wildcard zones on acorn-caddy require a DNS provider");
  return { dnsProvider, wildcardZones };
}

/** Context validateRoute assumes when the levels above the route are unknown. */
function standaloneTlsContext(route: EdgeRouteSpec, settings: EdgeSettings): ResolvedTlsContext {
  const { strategies } = resolveTlsContext(route, {});
  const wildcardHost = route.domains.find(domain => strategies[domain.host] === "wildcard_dns01")?.host;
  const zone = settings.wildcardZones.find(candidate => wildcardHost?.endsWith(`.${candidate}`));
  return { strategies, dnsProvider: settings.dnsProvider, wildcardZone: zone };
}

export function createCaddyEdge(options: CaddyEdgeOptions = {}): CaddyEdge {
  const settings = settingsFrom(options);
  const explainLabels = (input: EdgeLabelInput): CaddyLabelPlan =>
    planCaddyLabels(input.route, input.tlsContext, settings, input.multiNetwork ? input.networkName : undefined);
  return {
    kind: "caddy",
    containerName: options.containerName ?? DEFAULT_EDGE_CONTAINER,
    platformNetwork: options.platformNetwork ?? PLATFORM_NETWORK,
    explainLabels,
    labelsFor(input) {
      const plan = explainLabels(input);
      return plan.issues.length > 0 ? err(plan.issues) : ok(plan.labels);
    },
    validateRoute: route => planCaddyLabels(route, standaloneTlsContext(route, settings), settings).issues,
    containerLabels: () => edgeContainerLabels(settings),
  };
}
