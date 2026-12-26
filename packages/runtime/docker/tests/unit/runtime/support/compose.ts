import { AcornError, resolveTlsContext, type ConfigEmitter, type DeploymentSpec } from "@neotamia/ntacorn-contracts";
import type { ComposeRunner } from "@/compose";
import type { ComposeFile, ComposeService } from "@/emitter/types";
import type { FakeEngine } from "./fake-engine";

// Hand-written Compose output for the runtime tests while lot A's emitter is not merged. It follows
// the rules A implements (external networks and volumes, no `ports:`, edge labels from the edge,
// healthcheck for `command` checks only) on the few shapes these tests deploy.

export function fixtureEmitter(): ConfigEmitter<ComposeFile> {
  return {
    format: "compose",
    emit(spec: DeploymentSpec, { edge }) {
      const networkNames = new Map(spec.networks.map(network => [network.key, network.name]));
      const volumeNames = new Map(spec.volumes.map(volume => [volume.key, volume.name]));
      const services: Record<string, ComposeService> = {};
      for (const service of spec.services) {
        const firstNetwork = networkNames.get(service.networks[0]?.key ?? "") ?? "";
        let edgeLabels: Record<string, string> = {};
        if (service.edge) {
          const labelled = edge.labelsFor({
            service,
            route: service.edge,
            networkName: firstNetwork,
            multiNetwork: service.networks.length > 1,
            tlsContext: resolveTlsContext(service.edge, {}),
          });
          if (!labelled.ok) throw new AcornError("EDGE_LABEL_CONFLICT", "fixture edge labels refused");
          edgeLabels = labelled.value;
        }
        const check = service.healthCheck;
        services[service.key] = {
          image: service.image.digest ? `${service.image.ref}@${service.image.digest}` : service.image.ref,
          ...(service.command ? { command: service.command } : {}),
          environment: Object.fromEntries(
            service.env.map(entry => [entry.name, "value" in entry ? entry.value.replaceAll("$", "$$") : ""])
          ),
          expose: service.ports.map(port => String(port.containerPort)),
          networks: Object.fromEntries(service.networks.map(entry => [entry.key, { aliases: entry.aliases }])),
          volumes: service.volumes.map(entry => ({
            type: "volume" as const,
            source: entry.key,
            target: entry.mountPath,
          })),
          ...(check?.type === "command"
            ? {
                healthcheck: {
                  test: ["CMD", ...check.command],
                  interval: check.interval ?? "1s",
                  timeout: check.timeout ?? "1s",
                  start_period: check.startPeriod ?? "0s",
                  retries: check.retries ?? 3,
                },
              }
            : {}),
          restart: service.restart,
          labels: { ...service.labels, ...edgeLabels },
        };
      }
      return {
        name: spec.runtimeProject,
        services,
        networks: Object.fromEntries([...networkNames].map(([key, name]) => [key, { external: true as const, name }])),
        ...(volumeNames.size > 0
          ? {
              volumes: Object.fromEntries(
                [...volumeNames].map(([key, name]) => [key, { external: true as const, name }])
              ),
            }
          : {}),
      };
    },
  };
}

export interface FakeCompose extends ComposeRunner {
  files: ComposeFile[];
  failWith?: AcornError;
  /** Lines Compose prints on each up. */
  output?: string[];
}

/** Plays `docker compose up -d --remove-orphans` against the fake engine. */
export function createFakeCompose(engine: FakeEngine): FakeCompose {
  const compose: FakeCompose = {
    files: [],
    async up({ project, file, signal, onOutput }) {
      if (signal.aborted) throw signal.reason;
      compose.files.push(file);
      for (const line of compose.output ?? []) onOutput?.(line);
      if (compose.failWith) throw compose.failWith;
      for (const network of Object.values(file.networks))
        if (!engine.networks.has(network.name))
          throw new AcornError("RUNTIME_APPLY_FAILED", `network ${network.name} not found`);
      for (const container of engine.containers.values())
        if (container.Labels["com.docker.compose.project"] === project) {
          const service = container.Labels["com.docker.compose.service"] ?? "";
          const wanted = file.services[service];
          const same =
            wanted &&
            wanted.image === container.Image &&
            JSON.stringify(Object.keys(wanted.networks).map(key => file.networks[key]?.name)) ===
              JSON.stringify([...container.networks]);
          if (!same) engine.containers.delete(container.Id);
        }
      for (const [service, definition] of Object.entries(file.services)) {
        const name = `${project}-${service}-1`;
        if (engine.find(name)) continue;
        engine.addContainer({
          Name: name,
          Image: definition.image,
          Labels: {
            // Docker merges the image's labels under the container's own.
            ...engine.imageLabels.get(definition.image),
            ...definition.labels,
            "com.docker.compose.project": project,
            "com.docker.compose.service": service,
          },
          networks: new Set(Object.keys(definition.networks).map(key => file.networks[key]?.name ?? key)),
          ...(definition.healthcheck ? { health: "healthy" as const } : {}),
        });
      }
    },
  };
  return compose;
}
