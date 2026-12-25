import {
  AcornError,
  LABELS,
  isManagedBy,
  isOnServer,
  runtimeProjectName,
  type RuntimeResourceRef,
} from "@neotamia/ntacorn-contracts";
import { engineStep, type ContainerSummary, type EngineClient, type Labels } from "../engine";
import { PROBE_LABEL } from "../probe";

// Helpers shared by the adapter operations: Compose labels, container lookups and stream merging.

export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";

export const serviceOf = (container: ContainerSummary): string =>
  container.Labels?.[COMPOSE_SERVICE_LABEL] ?? (container.Names[0] ?? container.Id).replace(/^\//, "");

export const networksOf = (container: ContainerSummary): string[] =>
  Object.keys(container.NetworkSettings?.Networks ?? {});

/** Every container of a Compose project, ours or not: callers decide what to do with foreign ones. */
export function projectContainers(
  engine: EngineClient,
  project: string,
  service?: string
): Promise<ContainerSummary[]> {
  const label = [`${COMPOSE_PROJECT_LABEL}=${project}`];
  if (service) label.push(`${COMPOSE_SERVICE_LABEL}=${service}`);
  return engineStep("RUNTIME_UNAVAILABLE", `Could not list the containers of ${project}`, { project }, () =>
    engine.listContainers({ all: true, filters: { label } })
  );
}

/** True when the runtime may change the object carrying these labels. */
export type Owner = (labels: Labels | undefined) => boolean;

/**
 * Objects of this instance (I13) and, when the runtime runs for a server, of that server only
 * (I25). Objects without a server label belong to the local server (isOnServer).
 */
export function ownerOf(instanceId: string, serverId: string | undefined): Owner {
  return labels => isManagedBy(labels, instanceId) && (serverId === undefined || isOnServer(labels, serverId));
}

/** The service containers of a Compose project this runtime owns, probes excluded. */
export async function managedContainers(
  engine: EngineClient,
  owns: Owner,
  project: string,
  service?: string
): Promise<ContainerSummary[]> {
  const containers = await projectContainers(engine, project, service);
  return containers.filter(
    container => owns(container.Labels ?? undefined) && container.Labels?.[PROBE_LABEL] === undefined
  );
}

export const projectOf = (ref: RuntimeResourceRef): string => runtimeProjectName(ref.resourceId);

export function assertInstance(instanceId: string, actual: string, what: string): void {
  if (actual !== instanceId)
    throw new AcornError("VALIDATION_ERROR", `The ${what} belongs to another NTAcorn instance`, { instanceId: actual });
}

export const labelFilter = (instanceId: string): string[] => [
  `${LABELS.managed}=true`,
  `${LABELS.instance}=${instanceId}`,
];

/**
 * Interleaves async iterables as their items arrive. `onClose` runs when the consumer stops, before
 * the sources are asked to return, so that it can abort their pending reads.
 */
export async function* mergeStreams<T>(sources: AsyncIterable<T>[], onClose: () => void): AsyncGenerator<T> {
  const iterators = sources.map(source => source[Symbol.asyncIterator]());
  const pending = new Map<number, Promise<{ index: number; result: IteratorResult<T> }>>();
  const pull = (index: number) => {
    const iterator = iterators[index];
    if (iterator)
      pending.set(
        index,
        iterator.next().then(result => ({ index, result }))
      );
  };
  iterators.forEach((_, index) => pull(index));
  try {
    while (pending.size > 0) {
      const { index, result } = await Promise.race(pending.values());
      if (result.done) {
        pending.delete(index);
        continue;
      }
      pull(index);
      yield result.value;
    }
  } finally {
    onClose();
    for (const iterator of iterators) void iterator.return?.()?.catch(() => undefined);
    for (const promise of pending.values()) void promise.catch(() => undefined);
  }
}
