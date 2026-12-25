import { AcornError, LABELS, PLATFORM_NETWORK, isManagedBy, isOnServer } from "@neotamia/ntacorn-contracts";
import {
  EngineError,
  engineStep,
  type ContainerSummary,
  type EngineClient,
  type Labels,
  type NetworkInspect,
} from "../engine";

// Managed networks (NTA-80): idempotent labelled creation, edge attachment and removal of networks
// nobody uses any more. The runtime never changes a network without this instance's labels (I13),
// nor, when it runs for a server, a network of another server (I25).

export interface NetworkManager {
  /** Creates the network when missing. Refuses a network of the same name this instance does not manage. */
  ensure(network: { name: string; labels: Labels }): Promise<{ created: boolean }>;
  /** The edge container, which must exist and run (EDGE_UNAVAILABLE otherwise). */
  requireEdge(container: string): Promise<{ id: string }>;
  isAttached(network: string, container: string): Promise<boolean>;
  /** Connects the container; false when it already was. */
  attach(network: string, container: string): Promise<boolean>;
  /** Disconnects the container; false when it was not connected. */
  detach(network: string, container: string): Promise<boolean>;
  /** Containers (running or not) using the network, the ignored names excepted. */
  users(network: string, ignore?: string[]): Promise<ContainerSummary[]>;
  /**
   * Detaches the edge then removes the network when no other container uses it. Leaves untouched a
   * network that is missing, in use, not managed by this instance or the platform network.
   */
  release(network: string, edgeContainer: string): Promise<{ detached: boolean; removed: boolean }>;
  /** Every network managed by this instance (and on this server, when the manager has one). */
  listManaged(): Promise<NetworkInspect[]>;
}

const containerName = (summary: ContainerSummary): string => (summary.Names[0] ?? "").replace(/^\//, "");

/**
 * `serverId` scopes the manager to the objects of one server (I25): it labels what it creates and
 * leaves alone the networks of the other servers of the instance on the same daemon. Without it,
 * every network of the instance is its own, as in M1.
 */
export function createNetworkManager(engine: EngineClient, instanceId: string, serverId?: string): NetworkManager {
  const fail = (message: string, network: string) =>
    new AcornError("NETWORK_OPERATION_FAILED", message, { network, instanceId });
  const onServer = (labels: Labels | undefined) => serverId === undefined || isOnServer(labels, serverId);
  const owned = (labels: Labels | undefined) => isManagedBy(labels, instanceId) && onServer(labels);
  const serverLabel: Labels = serverId === undefined ? {} : { [LABELS.server]: serverId };

  async function inspectManaged(name: string): Promise<NetworkInspect | null> {
    const network = await engineStep(
      "NETWORK_OPERATION_FAILED",
      `Could not inspect network ${name}`,
      { network: name },
      () => engine.inspectNetwork(name)
    );
    if (network && !isManagedBy(network.Labels ?? undefined, instanceId))
      throw fail(`Network ${name} exists but is not managed by this NTAcorn instance`, name);
    if (network && !onServer(network.Labels ?? undefined))
      throw fail(`Network ${name} belongs to another server of this NTAcorn instance`, name);
    return network;
  }

  async function containerId(name: string): Promise<string | null> {
    const container = await engineStep(
      "NETWORK_OPERATION_FAILED",
      `Could not inspect container ${name}`,
      { container: name },
      () => engine.inspectContainer(name)
    );
    return container?.Id ?? null;
  }

  async function isAttached(network: string, container: string): Promise<boolean> {
    const [inspect, id] = await Promise.all([inspectManaged(network), containerId(container)]);
    if (!inspect) throw fail(`Network ${network} does not exist`, network);
    return id !== null && Object.hasOwn(inspect.Containers ?? {}, id);
  }

  async function users(network: string, ignore: string[] = []): Promise<ContainerSummary[]> {
    const containers = await engineStep(
      "NETWORK_OPERATION_FAILED",
      `Could not list the containers of network ${network}`,
      { network },
      () => engine.listContainers({ all: true, filters: { network: [network] } })
    );
    return containers.filter(container => !ignore.includes(containerName(container)));
  }

  return {
    async ensure({ name, labels }) {
      const foreign = labels[LABELS.instance];
      if (foreign !== undefined && foreign !== instanceId)
        throw fail(`Network ${name} is labelled for another NTAcorn instance`, name);
      const server = labels[LABELS.server];
      if (serverId !== undefined && server !== undefined && server !== serverId)
        throw fail(`Network ${name} is labelled for another server`, name);
      if (await inspectManaged(name)) return { created: false };
      const body = {
        Name: name,
        Driver: "bridge",
        Labels: { ...labels, ...serverLabel, [LABELS.managed]: "true", [LABELS.instance]: instanceId },
      };
      try {
        await engine.createNetwork(body);
        return { created: true };
      } catch (error) {
        // Created concurrently by another deployment: fine as long as it is ours.
        if (error instanceof EngineError && error.status === 409 && (await inspectManaged(name)))
          return { created: false };
        if (error instanceof EngineError)
          throw new AcornError("NETWORK_OPERATION_FAILED", `Could not create network ${name}`, {
            network: name,
            status: error.status,
            reason: error.reason,
          });
        throw error;
      }
    },

    async requireEdge(container) {
      const inspect = await engineStep(
        "EDGE_UNAVAILABLE",
        `Could not inspect the edge container ${container}`,
        { container },
        () => engine.inspectContainer(container)
      );
      if (!inspect?.State.Running)
        throw new AcornError("EDGE_UNAVAILABLE", `The edge container ${container} is not running`, { container });
      return { id: inspect.Id };
    },

    isAttached,

    async attach(network, container) {
      if (await isAttached(network, container)) return false;
      try {
        await engine.connectNetwork(network, container);
        return true;
      } catch (error) {
        if (error instanceof EngineError && (await isAttached(network, container))) return false;
        if (error instanceof EngineError)
          throw new AcornError("NETWORK_OPERATION_FAILED", `Could not attach ${container} to network ${network}`, {
            network,
            container,
            status: error.status,
            reason: error.reason,
          });
        throw error;
      }
    },

    async detach(network, container) {
      if (!(await isAttached(network, container))) return false;
      await engineStep(
        "NETWORK_OPERATION_FAILED",
        `Could not detach ${container} from network ${network}`,
        { network, container },
        () => engine.disconnectNetwork(network, container)
      );
      return true;
    },

    users,

    async release(network, edgeContainer) {
      const none = { detached: false, removed: false };
      if (network === PLATFORM_NETWORK) return none;
      const inspect = await engineStep(
        "NETWORK_OPERATION_FAILED",
        `Could not inspect network ${network}`,
        { network },
        () => engine.inspectNetwork(network)
      );
      if (!inspect || !owned(inspect.Labels ?? undefined)) return none;
      if ((await users(network, [edgeContainer])).length > 0) return none;
      const edgeId = await containerId(edgeContainer);
      let detached = false;
      if (edgeId && Object.hasOwn(inspect.Containers ?? {}, edgeId)) {
        await engineStep(
          "NETWORK_OPERATION_FAILED",
          `Could not detach ${edgeContainer} from network ${network}`,
          { network, container: edgeContainer },
          () => engine.disconnectNetwork(network, edgeContainer)
        );
        detached = true;
      }
      try {
        await engine.removeNetwork(network);
        return { detached, removed: true };
      } catch (error) {
        if (error instanceof EngineError && error.status === 404) return { detached, removed: false };
        // A container joined the network in the meantime: keep it.
        if (error instanceof EngineError && (await users(network, [edgeContainer])).length > 0)
          return { detached, removed: false };
        if (error instanceof EngineError)
          throw new AcornError("NETWORK_OPERATION_FAILED", `Could not remove network ${network}`, {
            network,
            status: error.status,
            reason: error.reason,
          });
        throw error;
      }
    },

    async listManaged() {
      const networks = await engineStep("NETWORK_OPERATION_FAILED", "Could not list the managed networks", {}, () =>
        engine.listNetworks({ label: [`${LABELS.managed}=true`, `${LABELS.instance}=${instanceId}`] })
      );
      return networks.filter(network => owned(network.Labels ?? undefined));
    },
  };
}
