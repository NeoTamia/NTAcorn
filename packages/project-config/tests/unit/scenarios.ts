import {
  builtImageTag,
  type DeploymentContext,
  type DeriveInput,
  type PaasConfigV1,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { WHOAMI } from "@neotamia/ntacorn-test-utils";
import { resolveInheritance } from "@/index";
import { DEPLOYMENT_ID, GIT_SHA, IDS, PAAS, context, deriveInput } from "./helpers";

// Golden scenarios: their DeploymentSpec is stored in tests/fixtures/specs and its hash is pinned.

export interface Scenario {
  name: string;
  context: DeploymentContext;
  paas?: PaasConfigV1 | undefined;
  extra?: Partial<DeriveInput>;
}

/** traefik/whoami exposed on its platform hostname, instance defaults only. */
const whoami: Scenario = { name: "whoami", context: context(WHOAMI) };

/** A Git application in a preview, project network scope, every optional feature used. */
function gitPreview(): Scenario {
  const spec: ResourceSpec = {
    type: "application",
    source: { kind: "git", repository: { url: "https://example.com/shop/api.git", ref: "feature/x" } },
    command: ["bun", "run", "start"],
    ports: [
      { name: "web", containerPort: 3000, protocol: "http" },
      { name: "debug", containerPort: 9229, protocol: "tcp" },
    ],
    volumes: [
      { name: "uploads", mountPath: "/data/uploads" },
      { name: "cache", mountPath: "/var/cache/app", retention: "retain" },
    ],
    restart: "on-failure",
    labels: { team: "payments", caddy: "dropped.example.com" },
    exposure: {
      http: {
        port: 3000,
        basicAuth: { user: "preview", passwordHash: "$2y$10$abcdefghijklmnopqrstuv" },
        customLabels: { "caddy.header": "X-Preview true" },
      },
    },
  };
  const ctx = context(spec, {
    domains: [
      { host: "pr-12.shop.example.com", origin: "custom", primary: true },
      { host: "web-pr-12-shop.preview.ntacorn.localhost", origin: "platform", redirectTo: "pr-12.shop.example.com" },
    ],
    variables: [
      { key: "LOG_LEVEL", value: "debug", isSecret: false, level: "environment" },
      { key: "NODE_ENV", value: "production", isSecret: false, level: "environment" },
      { key: "NODE_ENV", value: "preview", isSecret: false, level: "resource" },
      { key: "STRIPE_KEY", value: "sk_test_value", isSecret: true, level: "resource" },
    ],
  });
  ctx.environment = { ...ctx.environment, slug: "pr-12", kind: "preview", defaults: { strategy: "start-first" } };
  ctx.project.defaults = { network: { scope: "project" }, limits: { cpus: 0.5, memoryMb: 256 } };
  return {
    name: "git-preview",
    context: ctx,
    paas: PAAS,
    extra: {
      revision: 7,
      gitSha: GIT_SHA,
      // Lot D: a local build carries the local image id as digest; it is never appended to the ref.
      artifact: {
        imageRef: builtImageTag(IDS.resourceId, DEPLOYMENT_ID),
        imageDigest: `sha256:${"ab".repeat(32)}`,
      },
    },
  };
}

/** A worker that is not exposed, with a health check and a volume in a permanent environment. */
function worker(): Scenario {
  const spec: ResourceSpec = {
    type: "worker",
    source: { kind: "image", image: "ghcr.io/shop/worker:1.4.0" },
    healthCheck: { type: "command", command: ["/bin/healthcheck"] },
    volumes: [{ name: "queue", mountPath: "/var/lib/queue" }],
  };
  const ctx = context(spec);
  ctx.resource = { ...ctx.resource, slug: "jobs" };
  return { name: "worker", context: ctx, extra: { artifact: { imageRef: "ghcr.io/shop/worker:1.4.0" } } };
}

export function scenarios(): Scenario[] {
  return [whoami, gitPreview(), worker()];
}

export function deriveScenario(scenario: Scenario): DeriveInput {
  const { config } = resolveInheritance({ ...scenario.context, paas: scenario.paas });
  return deriveInput(config, scenario.context, scenario.extra);
}
