import {
  acornLabels,
  networkAliases,
  networkName,
  volumeName,
  type DeploymentSpec,
  type HealthCheckSpec,
  type NetworkScope,
  type ResourceSpec,
  type VolumeRetention,
} from "@neotamia/ntacorn-contracts";
import {
  WHOAMI,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  type TestIds,
} from "@neotamia/ntacorn-test-utils";

export const WHOAMI_IMAGE = "traefik/whoami:v1.11";

const UNEXPOSED: ResourceSpec = {
  type: "application",
  source: { kind: "image", image: WHOAMI_IMAGE },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
};

export interface SpecInput {
  ids: TestIds;
  scope?: NetworkScope;
  exposed?: boolean;
  environmentSlug?: string;
  resourceSlug?: string;
  revision?: number;
  healthCheck?: HealthCheckSpec;
  volumes?: { key: string; retention: VolumeRetention; mountPath: string }[];
}

/** whoami as a DeploymentSpec, built on the shared test-utils factories. */
export function whoamiSpec(input: SpecInput): DeploymentSpec {
  const scope = input.scope ?? "environment";
  const context = makeContext({ ids: input.ids, spec: input.exposed === false ? UNEXPOSED : WHOAMI });
  const environment = { ...context.environment, slug: input.environmentSlug ?? context.environment.slug };
  const resource = { id: context.resource.id, slug: input.resourceSlug ?? context.resource.slug };
  const spec = makeDeploymentSpec({
    config: { ...makeEffectiveConfig(context), networkScope: scope },
    instanceId: input.ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: input.revision ?? 1,
    project: { id: context.project.id, slug: context.project.slug },
    environment: { id: environment.id, slug: environment.slug, kind: environment.kind },
    resource,
    artifact: { imageRef: WHOAMI_IMAGE },
  });
  const [service] = spec.services;
  if (!service) throw new Error("makeDeploymentSpec returned no service");
  service.networks = [{ key: "app", aliases: networkAliases(resource.slug, environment.slug, scope) }];
  const [network] = spec.networks;
  if (network) network.name = networkName(scope, { projectId: input.ids.projectId, environmentId: environment.id });
  if (input.healthCheck) service.healthCheck = input.healthCheck;
  for (const volume of input.volumes ?? []) {
    spec.volumes.push({
      key: volume.key,
      name: volumeName(resource.id, volume.key),
      retention: volume.retention,
      labels: acornLabels({
        instanceId: input.ids.instanceId,
        kind: "volume",
        projectId: input.ids.projectId,
        environmentId: environment.id,
        resourceId: resource.id,
      }),
    });
    service.volumes.push({ key: volume.key, mountPath: volume.mountPath });
  }
  return spec;
}

export const refOf = (spec: DeploymentSpec) => ({
  instanceId: spec.instanceId,
  projectId: spec.project.id,
  environmentId: spec.environment.id,
  resourceId: spec.resource.id,
});

export function recordingContext(signal: AbortSignal = new AbortController().signal) {
  const events: { type: string; message: string }[] = [];
  return { events, ctx: { signal, emit: (event: { type: string; message: string }) => events.push(event) } };
}
