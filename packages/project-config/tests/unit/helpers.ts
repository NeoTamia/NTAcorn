import { TEST_ARTIFACT, makeContext, type TestIds } from "@neotamia/ntacorn-test-utils";
import type {
  DeploymentContext,
  DeriveInput,
  EffectiveConfig,
  PaasConfigV1,
  ResourceSpec,
} from "@neotamia/ntacorn-contracts";

/** Fixed ids: golden specs and pinned hashes must not depend on random values. */
export const IDS: TestIds = {
  instanceId: "01940000-0000-7000-8000-000000000001",
  projectId: "01940000-0000-7000-8000-000000000002",
  environmentId: "01940000-0000-7000-8000-000000000003",
  resourceId: "01940000-0000-7000-8000-000000000004",
};
export const DEPLOYMENT_ID = "01940000-0000-7000-8000-000000000005";
export const GIT_SHA = "0123456789abcdef0123456789abcdef01234567";

/** An application built from Git, exposed on port 3000. */
export const GIT_APP: ResourceSpec = {
  type: "application",
  source: { kind: "git", repository: { url: "https://example.com/shop/api.git", ref: "main" } },
  exposure: { http: { port: 3000 } },
};

export const PAAS: PaasConfigV1 = {
  version: 1,
  build: { type: "dockerfile", dockerfile: "Dockerfile", context: "." },
  services: {
    web: {
      port: 3000,
      healthCheck: { type: "http", path: "/health", interval: "10s", timeout: "5s", startPeriod: "10s", retries: 3 },
    },
  },
};

/** makeContext from test-utils with fixed ids; exposed resources keep their platform hostname. */
export function context(spec: ResourceSpec = GIT_APP, overrides: Partial<DeploymentContext> = {}): DeploymentContext {
  const base = makeContext({ ids: IDS, spec });
  const exposed = (spec.type === "application" || spec.type === "container") && spec.exposure !== undefined;
  const domains = exposed ? [{ host: "web-production-shop.ntacorn.localhost", origin: "platform" as const }] : [];
  return { ...base, domains, ...overrides };
}

export function deriveInput(
  config: EffectiveConfig,
  ctx: DeploymentContext,
  extra: Partial<DeriveInput> = {}
): DeriveInput {
  return {
    config,
    instanceId: ctx.instance.instanceId,
    deploymentId: DEPLOYMENT_ID,
    revision: 1,
    project: { id: ctx.project.id, slug: ctx.project.slug },
    environment: { id: ctx.environment.id, slug: ctx.environment.slug, kind: ctx.environment.kind },
    resource: { id: ctx.resource.id, slug: ctx.resource.slug },
    artifact: TEST_ARTIFACT,
    ...extra,
  };
}
