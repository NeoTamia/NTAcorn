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
