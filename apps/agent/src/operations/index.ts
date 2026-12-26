import {
  AcornError,
  type Artifact,
  type BackupTransferResult,
  type DeployResult,
  type ErrorCode,
  type OperationEvent,
  type OperationKind,
  type ReconcileReport,
  type RuntimeEvent,
  type StartOperationBody,
  type StartOperationResult,
} from "@neotamia/ntacorn-contracts";
import { errorFields, silentLog, type Logger } from "../logger";

// Operation manager (lot K): in-memory journal with `seq`, kept one hour after the end, idempotent by
// key, cancelled through an AbortController, at most one deploy at a time per resource. Long calls of
// the control plane (deploy, build, reconcile) run here and stream their journal over SSE, so a
// dropped connection resumes with `after=<seq>` instead of restarting the work.

export type OperationResult = DeployResult | Artifact | ReconcileReport | BackupTransferResult;

export interface OperationContext {
  signal: AbortSignal;
  emit(event: RuntimeEvent): void;
}

/** Runs one operation; the manager journals its events and its outcome. */
export type OperationRunner = (body: StartOperationBody, ctx: OperationContext) => Promise<OperationResult>;

export interface OperationManager {
  /** Starts the operation, or returns the one already started with the same `idempotencyKey`. */
  start(body: StartOperationBody): Promise<StartOperationResult>;
  /**
   * Entries after `after`, then the live ones; ends after the result or the error, or when `signal`
   * aborts. Throws OPERATION_NOT_FOUND at once for an unknown or expired operation.
   */
  events(operationId: string, after: number | undefined, signal: AbortSignal): AsyncIterable<OperationEvent>;
  /** Aborts a running operation, whose journal then ends with CANCELLED. No-op once it ended. */
  cancel(operationId: string): Promise<void>;
  /** Aborts every running operation and stops the retention timer (shutdown). */
  close(): void;
}

export interface OperationManagerOptions {
  run: OperationRunner;
  /** How long a finished operation stays readable. Default one hour. */
  retentionMs?: number | undefined;
  /** Journal entries kept per operation; later `log` events are dropped. Default 10 000. */
  maxEntries?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
  log?: Logger | undefined;
}

const DEFAULT_RETENTION_MS = 3_600_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const SWEEP_INTERVAL_MS = 60_000;
const MESSAGE_MAX_LENGTH = 2000;

interface Operation {
  id: string;
  key: string;
  kind: OperationKind;
  /** Resource of a deploy operation: one at a time per resource. */
  resourceId: string | undefined;
  entries: OperationEvent[];
  done: boolean;
  finishedAt: number | undefined;
  droppedLogs: number;
  controller: AbortController;
  waiters: Set<() => void>;
}

/** What a failure becomes in the journal: AcornError messages are safe, anything else is hidden. */
function errorEntry(error: unknown, cancelled: boolean): { code: ErrorCode; message: string } {
  if (cancelled) return { code: "CANCELLED", message: "The operation was cancelled" };
  if (error instanceof AcornError) return { code: error.code, message: error.message.slice(0, MESSAGE_MAX_LENGTH) };
  return { code: "INTERNAL_ERROR", message: "Unexpected agent failure" };
}

export function createOperationManager(options: OperationManagerOptions): OperationManager {
  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const log = options.log ?? silentLog;
  const byId = new Map<string, Operation>();
  const byKey = new Map<string, Operation>();

  function sweep(): void {
    const limit = now() - retentionMs;
    for (const operation of byId.values())
      if (operation.finishedAt !== undefined && operation.finishedAt <= limit) {
        byId.delete(operation.id);
        if (byKey.get(operation.key) === operation) byKey.delete(operation.key);
      }
  }
  const timer = setInterval(sweep, Math.min(SWEEP_INTERVAL_MS, retentionMs));
  timer.unref();

  function append(operation: Operation, entry: DistributiveOmit<OperationEvent, "seq">): void {
    if (operation.done) return;
    operation.entries.push({ ...entry, seq: operation.entries.length + 1 } as OperationEvent);
    for (const wake of operation.waiters) wake();
    operation.waiters.clear();
  }

  function emit(operation: Operation, event: RuntimeEvent): void {
    // Keeps the journal bounded: a build can print far more lines than anyone replays. Room is kept
    // for the warning and the final entry.
    if (operation.entries.length >= maxEntries - 2 && event.type === "log") {
      if (operation.droppedLogs++ === 0)
        append(operation, {
          type: "event",
          event: { type: "warning", message: "Too many log lines: the next ones are not journaled" },
        });
      return;
    }
    append(operation, { type: "event", event: { ...event, at: event.at ?? new Date(now()).toISOString() } });
  }

  function finish(operation: Operation, entry: DistributiveOmit<OperationEvent, "seq">): void {
    append(operation, entry);
    operation.done = true;
    operation.finishedAt = now();
  }

  function find(operationId: string): Operation {
    sweep();
    const operation = byId.get(operationId);
    if (!operation) throw new AcornError("OPERATION_NOT_FOUND", "No such operation on this agent");
    return operation;
  }

  async function execute(operation: Operation, body: StartOperationBody): Promise<void> {
    const started = now();
    const fields = {
      operationId: operation.id,
      kind: operation.kind,
      ...(operation.resourceId ? { resourceId: operation.resourceId } : {}),
    };
    log("info", "operation.started", fields);
    try {
      const result = await options.run(body, {
        signal: operation.controller.signal,
        emit: event => emit(operation, event),
      });
      if (operation.controller.signal.aborted) throw operation.controller.signal.reason;
      finish(operation, { type: "result", result });
      log("info", "operation.finished", { ...fields, outcome: "succeeded", durationMs: now() - started });
    } catch (error) {
      const cancelled = operation.controller.signal.aborted;
      const entry = errorEntry(error, cancelled);
      finish(operation, { type: "error", error: entry });
      log(cancelled ? "info" : "warn", "operation.finished", {
        ...fields,
        outcome: cancelled ? "cancelled" : "failed",
        durationMs: now() - started,
        ...errorFields(error),
        errorCode: entry.code,
      });
    }
  }

  return {
    async start(body) {
      sweep();
      const existing = byKey.get(body.idempotencyKey);
      if (existing) {
        if (existing.kind !== body.kind)
          throw new AcornError("VALIDATION_ERROR", `This idempotency key belongs to a ${existing.kind} operation`);
        return { operationId: existing.id };
      }
      const resourceId = body.kind === "deploy" ? body.deploy?.spec.resource.id : undefined;
      if (resourceId !== undefined)
        for (const operation of byId.values())
          if (!operation.done && operation.kind === "deploy" && operation.resourceId === resourceId)
            throw new AcornError(
              "DEPLOYMENT_STATE_CONFLICT",
              "Another deploy of this resource is running on the agent",
              {
                operationId: operation.id,
              }
            );
      const operation: Operation = {
        id: Bun.randomUUIDv7(),
        key: body.idempotencyKey,
        kind: body.kind,
        resourceId,
        entries: [],
        done: false,
        finishedAt: undefined,
        droppedLogs: 0,
        controller: new AbortController(),
        waiters: new Set(),
      };
      byId.set(operation.id, operation);
      byKey.set(operation.key, operation);
      void execute(operation, body);
      return { operationId: operation.id };
    },

    events(operationId, after = 0, signal) {
      const operation = find(operationId);
      return (async function* (): AsyncGenerator<OperationEvent> {
        // seq starts at 1 and grows by one: the entry of seq n sits at index n - 1.
        let index = after;
        while (!signal.aborted) {
          while (index < operation.entries.length) yield operation.entries[index++] as OperationEvent;
          if (operation.done) return;
          // oxlint-disable-next-line no-await-in-loop -- waits for the next entry, then replays it
          await new Promise<void>(resolve => {
            const wake = () => {
              signal.removeEventListener("abort", wake);
              operation.waiters.delete(wake);
              resolve();
            };
            operation.waiters.add(wake);
            signal.addEventListener("abort", wake, { once: true });
          });
        }
      })();
    },

    async cancel(operationId) {
      const operation = find(operationId);
      if (operation.done || operation.controller.signal.aborted) return;
      log("info", "operation.cancelling", { operationId, kind: operation.kind });
      operation.controller.abort(new AcornError("CANCELLED", "The operation was cancelled"));
    },

    close() {
      clearInterval(timer);
      for (const operation of byId.values())
        if (!operation.done) operation.controller.abort(new AcornError("CANCELLED", "The agent is stopping"));
    },
  };
}

/** Omit over each member of a union, keeping it discriminated. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
