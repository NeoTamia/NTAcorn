// Public API of @neotamia/ntacorn-edge-caddy (lot C): Caddy (caddy-docker-proxy) labels per TLS
// strategy (spec 3.7) and the EdgeProvider. Pure: never calls Docker.
import { DEFAULT_EDGE_CONTAINER, PLATFORM_NETWORK, type EdgeProvider } from "@neotamia/ntacorn-contracts";

export interface CaddyEdgeOptions {
  /** Default "acorn-caddy". */
  containerName?: string | undefined;
  /** DNS provider configured on acorn-caddy, for the DNS-01 strategies. */
  dnsProvider?: "cloudflare" | "none" | undefined;
  /** Zones whose wildcard site is declared on acorn-caddy (wildcard_dns01). */
  wildcardZones?: string[] | undefined;
  /** Default "acorn-platform". */
  platformNetwork?: string | undefined;
}

export function createCaddyEdge(options: CaddyEdgeOptions = {}): EdgeProvider {
  const containerName = options.containerName ?? DEFAULT_EDGE_CONTAINER;
  void (options.platformNetwork ?? PLATFORM_NETWORK);
  const notImplemented = (): never => {
    throw new Error("edge-caddy is not implemented yet (lot C)");
  };
  return { kind: "caddy", containerName, labelsFor: notImplemented, validateRoute: notImplemented };
}
