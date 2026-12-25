import {
  AcornError,
  IN_FLIGHT_STATUSES,
  canTransition,
  isTerminal,
  type DeploymentEventInput,
  type DeploymentRecord,
  type DeploymentStatus,
  type DeploymentStore,
} from "@neotamia/ntacorn-contracts";

export interface MemoryDeploymentStore extends DeploymentStore {
  readonly records: Map<string, DeploymentRecord>;
  readonly events: { deploymentId: string; event: DeploymentEventInput }[];
  /** Makes the lease of a deployment expire now. */
  expireLease(deploymentId: string): void;
  /** Statuses a deployment went through, from its events. */
  history(deploymentId: string): DeploymentStatus[];
}

const inFlight = (status: DeploymentStatus) => (IN_FLIGHT_STATUSES as readonly DeploymentStatus[]).includes(status);

/**
 * In-memory DeploymentStore with the same guarantees as the PostgreSQL one (I3, I4, I5, I6), for
 * unit tests of the pipeline and the API.
 */
export function createMemoryDeploymentStore(): MemoryDeploymentStore {
  const records = new Map<string, DeploymentRecord>();
  const revisions = new Map<string, number>();
  const events: { deploymentId: string; event: DeploymentEventInput }[] = [];

  const mustGet = (id: string): DeploymentRecord => {
    const record = records.get(id);
    if (!record) throw new AcornError("DEPLOYMENT_NOT_FOUND", `Deployment ${id} not found`);
    return record;
  };
  const writeOnce = (id: string, key: "effectiveConfig" | "artifact" | "spec", values: Partial<DeploymentRecord>) => {
    const record = mustGet(id);
    if (record[key] !== undefined)
      throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `The ${key} of ${id} is already written`);
    Object.assign(record, structuredClone(values));
  };
  const ofResource = (resourceId: string) => [...records.values()].filter(entry => entry.resourceId === resourceId);
  const supersedeActive = (resourceId: string, except: string): string | null => {
    const active = ofResource(resourceId).find(entry => entry.status === "active" && entry.id !== except);
    if (!active) return null;
    Object.assign(active, { status: "superseded", finishedAt: new Date() });
    return active.id;
  };

  return {
    records,
    events,
    expireLease(id) {
      mustGet(id).leaseExpiresAt = new Date(0);
    },
    history(id) {
      return events
        .filter(entry => entry.deploymentId === id && entry.event.type === "status_changed" && entry.event.toStatus)
        .map(entry => entry.event.toStatus as DeploymentStatus);
    },

    async enqueue(input) {
      const revision = (revisions.get(input.resourceId) ?? 0) + 1;
      revisions.set(input.resourceId, revision);
      const record: DeploymentRecord = {
        id: Bun.randomUUIDv7(),
        resourceId: input.resourceId,
        revision,
        status: "queued",
        trigger: input.trigger,
        triggeredBy: input.triggeredBy,
        sourceRef: structuredClone(input.sourceRef),
        artifact: input.artifact ? structuredClone(input.artifact) : undefined,
        rollbackOf: input.rollbackOf,
        queuedAt: new Date(),
      };
      records.set(record.id, record);
      return structuredClone(record);
    },
    async get(id) {
      const record = records.get(id);
      return record ? structuredClone(record) : null;
    },
    async listQueued(limit) {
      return [...records.values()]
        .filter(entry => entry.status === "queued")
        .toSorted((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime() || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(entry => structuredClone(entry));
    },
    async claim(id, owner, leaseMs) {
      const record = records.get(id);
      if (!record || record.status !== "queued") return null;
      const siblings = ofResource(record.resourceId);
      if (siblings.some(entry => inFlight(entry.status))) return null;
      if (siblings.some(entry => entry.status === "queued" && entry.revision < record.revision)) return null;
      Object.assign(record, {
        status: "preparing",
        leaseOwner: owner,
        leaseExpiresAt: new Date(Date.now() + leaseMs),
        startedAt: new Date(),
      });
      return structuredClone(record);
    },
    async renewLease(id, owner, leaseMs) {
      const record = records.get(id);
      if (!record || record.leaseOwner !== owner || !inFlight(record.status)) return false;
      if (!record.leaseExpiresAt || record.leaseExpiresAt.getTime() <= Date.now()) return false;
      record.leaseExpiresAt = new Date(Date.now() + leaseMs);
      return true;
    },
    async transition(id, from, to, patch) {
      if (!canTransition(from, to))
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `Transition ${from} -> ${to} is not allowed`);
      if (to === "active") throw new AcornError("INTERNAL_ERROR", "Use activate()");
      const record = mustGet(id);
      if (record.status !== from)
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `Deployment ${id} is no longer ${from}`);
      if (["starting", "verifying"].includes(to) && (!record.spec || !record.specHash))
        throw new AcornError("INTERNAL_ERROR", "deployments_snapshot_before_start");
      record.status = to;
      if (patch?.error) record.error = structuredClone(patch.error);
      if (isTerminal(to))
        Object.assign(record, { finishedAt: new Date(), leaseOwner: undefined, leaseExpiresAt: undefined });
      return structuredClone(record);
    },
    async writeEffectiveConfig(id, config) {
      writeOnce(id, "effectiveConfig", { effectiveConfig: config });
    },
    async writeArtifact(id, artifact) {
      writeOnce(id, "artifact", { artifact });
    },
    async writeSnapshot(id, snapshot) {
      writeOnce(id, "spec", { spec: snapshot.spec, specHash: snapshot.specHash });
    },
    async supersedeActive(resourceId, except) {
      return supersedeActive(resourceId, except);
    },
    async activate(id) {
      const record = mustGet(id);
      if (record.status !== "verifying")
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `Deployment ${id} is ${record.status}`);
      const superseded = supersedeActive(record.resourceId, id);
      Object.assign(record, {
        status: "active",
        activatedAt: new Date(),
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
      });
      return { superseded };
    },
    async failExpiredLeases(now = new Date()) {
      const expired = [...records.values()].filter(
        entry => inFlight(entry.status) && entry.leaseExpiresAt && entry.leaseExpiresAt.getTime() < now.getTime()
      );
      for (const record of expired)
        Object.assign(record, {
          status: "failed",
          error: { code: "INTERRUPTED", message: "The worker running this deployment stopped before it finished" },
          finishedAt: new Date(),
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
        });
      return expired.map(entry => structuredClone(entry));
    },
    async appendEvent(deploymentId, event) {
      events.push({ deploymentId, event: structuredClone(event) });
    },
  };
}
