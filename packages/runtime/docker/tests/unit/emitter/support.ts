import {
  environmentNetworkName,
  projectNetworkName,
  volumeName,
  acornLabels,
  type DeploymentSpec,
  type EdgeLabelInput,
  type EdgeLabeler,
  type EffectiveConfig,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import {
  TEST_ARTIFACT,
  WHOAMI,
  createFakeEdge,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
} from "@neotamia/ntacorn-test-utils";

export { createFakeEdge, WHOAMI };

export const FIXTURES = new URL("../../fixtures/compose/", import.meta.url);

/** Fixed ids, so that golden files stay byte for byte the same. */
export const IDS = {
  instanceId: "0194d1a0-0000-7000-8000-000000000001",
  projectId: "0194d1a0-0000-7000-8000-000000000002",
  environmentId: "0194d1a0-0000-7000-8000-000000000003",
  resourceId: "0194d1a0-0000-7000-8000-000000000004",
};
export const DEPLOYMENT_ID = "0194d1a0-0000-7000-8000-000000000005";

/**
 * `shop/production/web` running traefik/whoami, derived like the pipeline does. Deep-copied: the
 * spec shares arrays with the WHOAMI constant, and a test that edits it would change the golden
 * files of every test that runs after it.
 */
export function whoamiSpec(
  options: { resource?: ResourceSpec; config?: Partial<EffectiveConfig> } = {}
): DeploymentSpec {
  const context = makeContext({ ids: IDS, spec: options.resource ?? WHOAMI });
  return structuredClone(
    makeDeploymentSpec({
      config: { ...makeEffectiveConfig(context), ...options.config },
      instanceId: IDS.instanceId,
      deploymentId: DEPLOYMENT_ID,
      revision: 1,
      project: { id: IDS.projectId, slug: "shop" },
      environment: { id: IDS.environmentId, slug: "production", kind: "permanent" },
      resource: { id: IDS.resourceId, slug: "web" },
      artifact: TEST_ARTIFACT,
    })
  );
}

/** Adds the project network next to the environment one, the service joining both. */
export function withSecondNetwork(spec: DeploymentSpec): DeploymentSpec {
  const next = structuredClone(spec);
  next.networks.push({
    key: "shared",
    name: projectNetworkName(IDS.projectId),
    scope: "project",
    labels: acornLabels({
      instanceId: IDS.instanceId,
      kind: "network",
      projectId: IDS.projectId,
      networkScope: "project",
    }),
  });
  for (const service of next.services) service.networks.push({ key: "shared", aliases: ["web.production"] });
  return next;
}

export function withVolume(spec: DeploymentSpec): DeploymentSpec {
  const next = structuredClone(spec);
  next.volumes.push({
    key: "data",
    name: volumeName(IDS.resourceId, "data"),
    retention: "retain",
    labels: acornLabels({ instanceId: IDS.instanceId, kind: "volume", resourceId: IDS.resourceId }),
  });
  for (const service of next.services) service.volumes.push({ key: "data", mountPath: "/data" });
  return next;
}

export const ENVIRONMENT_NETWORK = environmentNetworkName(IDS.environmentId);

/**
 * The fake edge, plus a Caddy-like basic auth label when the route asks for one: enough to check
 * that bcrypt hashes survive Compose interpolation.
 */
export function fixtureEdge(): EdgeLabeler {
  const fake = createFakeEdge();
  return {
    labelsFor(input) {
      const result = fake.labelsFor(input);
      const auth = input.route.basicAuth;
      if (!result.ok || !auth) return result;
      return { ok: true, value: { ...result.value, [`caddy.basic_auth.${auth.user}`]: auth.passwordHash } };
    },
  };
}

/** The fake edge, recording every input it receives. */
export function recordingEdge(): EdgeLabeler & { inputs: EdgeLabelInput[] } {
  const fake = createFakeEdge();
  const inputs: EdgeLabelInput[] = [];
  return {
    inputs,
    labelsFor(input) {
      inputs.push(input);
      return fake.labelsFor(input);
    },
  };
}
