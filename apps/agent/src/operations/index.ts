import type { OperationEvent, StartOperationBody, StartOperationResult } from "@neotamia/ntacorn-contracts";

// Operation manager (lot K): in-memory journal with `seq`, kept one hour after the end, idempotent by
// key, cancelled through an AbortController, at most one deploy at a time per resource.

export interface OperationManager {
  start(body: StartOperationBody): Promise<StartOperationResult>;
  /** Entries after `after`, then the live ones; ends after the result or the error. */
  events(operationId: string, after: number | undefined, signal: AbortSignal): AsyncIterable<OperationEvent>;
  cancel(operationId: string): Promise<void>;
}

export interface OperationManagerOptions {
  /** How long a finished operation stays readable. Default one hour. */
  retentionMs?: number | undefined;
}

export function createOperationManager(_options: OperationManagerOptions = {}): OperationManager {
  throw new Error("not implemented");
}
