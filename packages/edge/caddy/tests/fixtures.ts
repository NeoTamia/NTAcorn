import {
  resolveTlsContext,
  type DomainAttachment,
  type EdgeLabelInput,
  type EdgeRouteSpec,
  type ResolvedTlsContext,
} from "@neotamia/ntacorn-contracts";
import {
  TEST_ARTIFACT,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
  type TestIds,
} from "@neotamia/ntacorn-test-utils";

/** A bcrypt hash of "secret" (cost 14): basic auth only ever stores the hash. */
export const BCRYPT_SECRET = "$2a$14$Zkx19XLiW6VYouLHR5NmfOFU0z2GTNmpkT/5qqR7hx4IjWJPDhjvG";

/** The whoami deployment of the test utils, with its route replaced by the given domains. */
export function labelInput(
  route: Partial<EdgeRouteSpec> & { domains: DomainAttachment[] },
  tls: Partial<ResolvedTlsContext> = {},
  ids: TestIds = testIds()
): EdgeLabelInput {
  const context = makeContext({ ids });
  const spec = makeDeploymentSpec({
    config: makeEffectiveConfig(context),
    instanceId: ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: 1,
    project: { id: ids.projectId, slug: context.project.slug },
    environment: { id: ids.environmentId, slug: context.environment.slug, kind: context.environment.kind },
    resource: { id: ids.resourceId, slug: context.resource.slug },
    artifact: TEST_ARTIFACT,
  });
  const [service] = spec.services;
  const [network] = spec.networks;
  if (!service?.edge || !network) throw new Error("makeDeploymentSpec gives an exposed service");
  const full: EdgeRouteSpec = { servicePort: service.edge.servicePort, ...route };
  return {
    service,
    route: full,
    networkName: network.name,
    multiNetwork: false,
    tlsContext: { ...resolveTlsContext(full, {}), ...tls },
  };
}

/**
 * Custom labels on the allowlist, each set on one route (`caddy` site). The unit tests check that
 * they pass; the integration test serves them all on a live acorn-caddy and then checks that a
 * later route still applies, which proves Caddy loaded them (M12).
 */
export const ALLOWED_CUSTOM_LABELS: Readonly<Record<string, Record<string, string>>> = {
  headers: {
    "caddy.header.X-Frame-Options": "DENY",
    "caddy.header.-Server": "",
    "caddy.header.Content-Security-Policy": `"default-src 'self'; img-src *"`,
    "caddy.header_1": "X-Robots-Tag noindex",
    "caddy.header_2": "?Cache-Control max-age=60",
    "caddy.request_header": "X-Request-Host {host}",
    "caddy.reverse_proxy.header_up": "X-Real-IP {remote_host}",
    "caddy.reverse_proxy.header_down": "-X-Powered-By",
  },
  rewrites: {
    "caddy.encode": "zstd gzip",
    "caddy.redir": "/old /new permanent",
    "caddy.rewrite": "/app /index.html",
    "caddy.1_uri": "strip_prefix /api",
    "caddy.2_uri": "replace /old/ /new/ 1",
    "caddy.request_body.max_size": "10MB",
  },
  matchers: {
    "caddy.@admin.0_path": "/admin* /internal/*",
    // The test client comes from a private range: only documentation ranges are excluded here.
    "caddy.@admin.1_not.remote_ip": "203.0.113.0/24 198.51.100.7 2001:db8::/32",
    "caddy.respond": "@admin 403",
    "caddy.@lan.client_ip": "private_ranges 10.0.0.1",
    "caddy.header_1": "@lan X-Lan yes",
    "caddy.@posts.method": "POST PUT",
    "caddy.@posts.header": "Content-Type application/json",
    "caddy.@posts.protocol": "https",
    "caddy.header": "@posts",
    "caddy.header.X-Write": "yes",
  },
  compression: {
    "caddy.encode.gzip": "6",
    "caddy.encode.zstd": "better",
    "caddy.encode.minimum_length": "512",
    "caddy.redir_1": "/docs /documentation/ 302",
  },
};
