import {
  AGENT_PATHS,
  AcornError,
  AgentEdgeStatsSchema,
  AgentHealthSchema,
  CertificateCsrResponseSchema,
  DeploymentLogPageSchema,
  CertificateProbeResponseSchema,
  DEFAULT_AGENT_REATTACH_TIMEOUT_MS,
  InstalledCertificateSchema,
  LogLineSchema,
  OPERATION_RESULT_SCHEMAS,
  OperationEventSchema,
  RuntimeStatusSchema,
  StartOperationResultSchema,
  deliveredSecrets,
  parseWith,
  type AgentBuildRequest,
  type BackupTransferResult,
  type AgentClient,
  type Artifact,
  type CertificateCsrResponse,
  type CertificateProbeResult,
  type DeployResult,
  type InstalledCertificate,
  type LogLine,
  type LogOptions,
  type OperationKind,
  type ReconcileReport,
  type RuntimeEvent,
  type RuntimeResourceRef,
  type RuntimeStatus,
  type StartOperationBody,
} from "@neotamia/ntacorn-contracts";
import type { Static, TSchema } from "typebox";
import { invalidAnswer, isUnreachable, operationError, problemError, transportError } from "./errors";
import { readSse, type SseItem } from "./sse";
import { openRemoteTerminal } from "./terminal";
import { createAgentTreaty } from "./treaty";

// RemoteAgent (NTA-13, spec M2 4.2, M2-H): the AgentClient of a remote server. Short commands are
// Eden Treaty calls; deploy, build and reconcile are agent operations whose journal is read as
// server-sent events with a plain fetch, so the stream can be resumed with `after=<seq>`.

export interface RemoteAgentOptions {
  /** Agent endpoint, `https://host:port` (Server.endpoint). */
  endpoint: string;
  /** mTLS fetch (mtlsFetch) holding the control plane client certificate and the pinned fingerprint. */
  fetch: typeof fetch;
  /**
   * How long an operation keeps trying to reach the agent (start, then reattaching to its event
   * stream) before failing with AGENT_UNREACHABLE (M2-H). Default DEFAULT_AGENT_REATTACH_TIMEOUT_MS.
   */
  reattachTimeoutMs?: number | undefined;
  /** Server of this agent, set on resource refs and desired states that carry none. */
  serverId?: string | undefined;
  /** Timeout of a short call (health, restart, stop, remove, status, probes). Default 60 s. */
  requestTimeoutMs?: number | undefined;
  /**
   * Silence on an operation stream after which the client reconnects (resuming with `after`):
   * a half-open connection to a dead node never ends otherwise. Default 60 s.
   */
  streamIdleTimeoutMs?: number | undefined;
  /** Delay before reconnecting, until the stream's own `retry` field sets one. Default 500 ms. */
  retryDelayMs?: number | undefined;
  /** How long a cancelled operation is followed for its final entry. Default 10 s. */
  cancelGraceMs?: number | undefined;
}

/** AgentClient plus the agent calls the control plane makes outside the pipeline. */
export interface RemoteAgent extends AgentClient {
  status(ref: RuntimeResourceRef): Promise<RuntimeStatus>;
  /** Renewal, step 1 (POST /v1/certificate/csr): a CSR for a new key kept by the agent. */
  createCertificateCsr(): Promise<CertificateCsrResponse>;
  /** Renewal, step 2 (PUT /v1/certificate): the agent swaps its TLS identity. Pin the new fingerprint. */
  installCertificate(certificatePem: string): Promise<InstalledCertificate>;
}

interface OperationResults {
  deploy: DeployResult;
  build: Artifact;
  reconcile: ReconcileReport;
  backup: BackupTransferResult;
}

/** What an Eden Treaty call resolves to: Eden turns a fetch failure into a 503 without response. */
interface EdenResult {
  data: unknown;
  error: { status: unknown; value: unknown } | null;
  response?: Response | undefined;
}

const EVENT_STREAM = "text/event-stream";
const CANCEL_TIMEOUT_MS = 10_000;
const MAX_PROBE_HOSTS = 200;

function valid<T extends TSchema>(schema: T, value: unknown, what: string): Static<T> {
  const parsed = parseWith(schema, undefined, value);
  if (!parsed.ok) throw invalidAnswer(what);
  return parsed.value;
}

function json(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw invalidAnswer(what);
  }
}

async function problemOf(response: Response): Promise<AcornError> {
  const body = await response.text().catch(() => "");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    value = undefined;
  }
  return problemError(response.status, value);
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const cancelled = () => new AcornError("CANCELLED", "Operation cancelled");

export function createRemoteAgent(options: RemoteAgentOptions): RemoteAgent {
  const endpoint = options.endpoint.replace(/\/+$/, "");
  const fetcher = options.fetch;
  const client = createAgentTreaty(endpoint, fetcher);
  const reattachTimeoutMs = options.reattachTimeoutMs ?? DEFAULT_AGENT_REATTACH_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 60_000;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const cancelGraceMs = options.cancelGraceMs ?? 10_000;

  const stamp = <T extends { serverId?: string | undefined }>(value: T): T =>
    options.serverId !== undefined && value.serverId === undefined ? { ...value, serverId: options.serverId } : value;

  /** One Treaty call: transport failures and problems become AcornErrors. */
  async function send(
    request: (init: { signal: AbortSignal }) => Promise<EdenResult>,
    timeoutMs = requestTimeoutMs
  ): Promise<unknown> {
    let result: EdenResult;
    try {
      result = await request({ signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw transportError(error);
    }
    if (result.error) {
      if (!result.response) throw transportError(result.error.value);
      throw problemError(Number(result.error.status), result.error.value);
    }
    return result.data;
  }

  /** POST /v1/operations, retried while the agent is unreachable: the idempotency key makes it safe. */
  async function startOperation(body: StartOperationBody, signal: AbortSignal): Promise<string> {
    let deadline: number | undefined;
    for (;;) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- retried one attempt after the other
        const data = await send(({ signal: timeout }) =>
          client.v1.operations.post(body, { fetch: { signal: timeout } })
        );
        return valid(StartOperationResultSchema, data, "operation id").operationId;
      } catch (error) {
        if (!isUnreachable(error)) throw error;
        deadline ??= Date.now() + reattachTimeoutMs;
        const left = deadline - Date.now();
        if (left <= 0) throw error;
        if (signal.aborted) throw cancelled();
        // oxlint-disable-next-line no-await-in-loop -- waits before the next attempt
        await sleep(Math.min(retryDelayMs, left), signal);
      }
    }
  }

  interface StreamState {
    /** Last seq received: the stream resumes after it. */
    after: number;
    retryMs: number;
  }
  type StreamOutcome<R> = { kind: "done"; result: R } | { kind: "cut" } | { kind: "aborted" };

  /**
   * Reads the journal of an operation from `state.after` until its last entry (`done`), a
   * disconnection or silence (`cut`, the caller reconnects) or the signal (`aborted`). A protocol
   * error, a problem or the operation's own error entry throws.
   */
  async function follow<K extends OperationKind>(
    operationId: string,
    kind: K,
    state: StreamState,
    handlers: { onEvent(event: RuntimeEvent): void; onConnected(): void },
    signal: AbortSignal
  ): Promise<StreamOutcome<OperationResults[K]>> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(abort, streamIdleTimeoutMs);
    };
    const path = AGENT_PATHS.operationEvents.replace(":operationId", encodeURIComponent(operationId));
    try {
      arm();
      let response: Response;
      try {
        response = await fetcher(`${endpoint}${path}?after=${state.after}`, {
          headers: { accept: EVENT_STREAM },
          signal: controller.signal,
        });
      } catch (error) {
        if (signal.aborted) return { kind: "aborted" };
        const failure = transportError(error);
        if (isUnreachable(failure)) return { kind: "cut" };
        throw failure;
      }
      if (!response.ok) {
        const problem = await problemOf(response);
        if (problem.code === "OPERATION_NOT_FOUND")
          throw new AcornError("INTERRUPTED", "The agent no longer knows the operation (restarted?)");
        throw problem;
      }
      if (!response.headers.get("content-type")?.startsWith(EVENT_STREAM) || !response.body)
        throw invalidAnswer("operation event stream");
      handlers.onConnected();

      const items = readSse(response.body);
      for (;;) {
        let next: IteratorResult<SseItem, void>;
        try {
          // oxlint-disable-next-line no-await-in-loop -- a stream is read one event after the other
          next = await items.next();
        } catch {
          return signal.aborted ? { kind: "aborted" } : { kind: "cut" };
        }
        if (next.done) return signal.aborted ? { kind: "aborted" } : { kind: "cut" };
        arm();
        const item = next.value;
        if (item.type === "comment") continue;
        if (item.type === "retry") {
          state.retryMs = Math.min(Math.max(item.retry, 10), 30_000);
          continue;
        }
        const entry = valid(OperationEventSchema, json(item.data, "operation event"), "operation event");
        if (entry.seq <= state.after) continue;
        if (entry.seq !== state.after + 1) throw invalidAnswer("operation journal (missing entries)");
        state.after = entry.seq;
        if (entry.type === "event") handlers.onEvent(entry.event);
        else if (entry.type === "error") throw operationError(entry.error);
        else {
          // The result schema of the kind this client started (OPERATION_RESULT_SCHEMAS).
          const result = valid(OPERATION_RESULT_SCHEMAS[kind], entry.result, `${kind} result`);
          return { kind: "done", result: result as OperationResults[K] };
        }
      }
    } finally {
      clearTimeout(idle);
      signal.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  /** Asks the agent to cancel, then follows the operation briefly so its resource is released. */
  async function cancel(operationId: string, kind: OperationKind, state: StreamState): Promise<never> {
    try {
      await send(
        ({ signal }) => client.v1.operations({ operationId }).cancel.post(undefined, { fetch: { signal } }),
        Math.min(requestTimeoutMs, CANCEL_TIMEOUT_MS)
      );
      await follow(
        operationId,
        kind,
        state,
        { onEvent: () => undefined, onConnected: () => undefined },
        AbortSignal.timeout(cancelGraceMs)
      );
    } catch {
      // Best effort: the operation may have ended, or the agent may be gone with it.
    }
    throw cancelled();
  }

  async function runOperation<K extends OperationKind>(
    kind: K,
    idempotencyKey: string,
    payload: NonNullable<StartOperationBody[K]>,
    signal: AbortSignal,
    onEvent: (event: RuntimeEvent) => void
  ): Promise<OperationResults[K]> {
    if (signal.aborted) throw cancelled();
    // The payload key is the kind, as validateStartOperation requires.
    const body = { kind, idempotencyKey, [kind]: payload } as StartOperationBody;
    const operationId = await startOperation(body, signal);
    const state: StreamState = { after: 0, retryMs: retryDelayMs };
    let deadline: number | undefined;
    const handlers = { onEvent, onConnected: () => (deadline = undefined) };
    for (;;) {
      if (signal.aborted) return cancel(operationId, kind, state);
      // oxlint-disable-next-line no-await-in-loop -- one connection after the other
      const outcome = await follow(operationId, kind, state, handlers, signal);
      if (outcome.kind === "done") return outcome.result;
      if (outcome.kind === "aborted") continue;
      deadline ??= Date.now() + reattachTimeoutMs;
      const left = deadline - Date.now();
      if (left <= 0) throw new AcornError("AGENT_UNREACHABLE", "The agent stayed unreachable during the operation");
      // oxlint-disable-next-line no-await-in-loop -- waits before reconnecting
      await sleep(Math.min(state.retryMs, left), signal);
    }
  }

  return {
    async deploy(spec, ctx) {
      // M5-A: the frozen values travel in the operation, over mTLS, and stay in the agent's memory.
      const secrets = await deliveredSecrets(spec, ctx.resolveSecret);
      return runOperation(
        "deploy",
        `${spec.deploymentId}:deploy`,
        { spec, ...(secrets.length > 0 ? { secrets } : {}) },
        ctx.signal,
        event => ctx.emit(event)
      );
    },

    async build(request, ctx) {
      if (request.source && !request.repository)
        throw new AcornError("VALIDATION_ERROR", "A remote build needs the repository its source was fetched from");
      const payload: AgentBuildRequest = {
        instanceId: request.instanceId,
        projectId: request.projectId,
        environmentId: request.environmentId,
        resourceId: request.resourceId,
        deploymentId: request.deploymentId,
        build: request.build,
        ...(request.source && request.repository
          ? {
              source: {
                git: request.repository,
                commitSha: request.source.commitSha,
                ...(ctx.credential ? { credential: ctx.credential } : {}),
              },
            }
          : {}),
      };
      return runOperation("build", `${request.deploymentId}:build`, payload, ctx.signal, event =>
        ctx.log.write(event.type === "warning" ? `warning: ${event.message}` : event.message)
      );
    },

    reconcile(desired, ctx) {
      // No deployment behind a reconcile: one key per call, stable across its retries.
      return runOperation(
        "reconcile",
        `${Bun.randomUUIDv7()}:reconcile`,
        { desired: stamp(desired) },
        ctx.signal,
        event => ctx.emit(event)
      );
    },

    // M5 (lot AD): the credentials, passwords and backup key of a transfer go in the operation
    // body over mTLS; the agent keeps them in memory and never journals them.
    transferBackup(idempotencyKey, transfer, ctx) {
      return runOperation("backup", idempotencyKey, transfer, ctx.signal, event => ctx.emit(event));
    },

    async restart(ref) {
      await send(({ signal }) => client.v1.resources.restart.post(stamp(ref), { fetch: { signal } }));
    },

    async stop(ref) {
      await send(({ signal }) => client.v1.resources.stop.post(stamp(ref), { fetch: { signal } }));
    },

    async remove(ref, removeOptions) {
      await send(({ signal }) =>
        client.v1.resources.remove.post({ ...stamp(ref), volumes: removeOptions.volumes }, { fetch: { signal } })
      );
    },

    async status(ref) {
      const data = await send(({ signal }) => client.v1.resources.status.post(stamp(ref), { fetch: { signal } }));
      return valid(RuntimeStatusSchema, data, "status");
    },

    async health() {
      const data = await send(({ signal }) => client.v1.health.get({ fetch: { signal } }));
      return valid(AgentHealthSchema, data, "health");
    },

    async probeCertificates(hosts) {
      const chunks: string[][] = [];
      for (let index = 0; index < hosts.length; index += MAX_PROBE_HOSTS)
        chunks.push(hosts.slice(index, index + MAX_PROBE_HOSTS));
      const answers = await Promise.all(
        chunks.map(async chunk => {
          const data = await send(({ signal }) =>
            client.v1.certificates.probe.post({ hosts: chunk }, { fetch: { signal } })
          );
          return valid(CertificateProbeResponseSchema, data, "certificate probe").items;
        })
      );
      return answers.flat() satisfies CertificateProbeResult[];
    },

    async createCertificateCsr() {
      const data = await send(({ signal }) => client.v1.certificate.csr.post(undefined, { fetch: { signal } }));
      return valid(CertificateCsrResponseSchema, data, "certificate request");
    },

    // M5-L: PUT and DELETE /v1/edge/certificates/:id, the manual certificates of the node's edge.
    async installManualCertificate(certificateId, body) {
      await send(({ signal }) => client.v1.edge.certificates({ certificateId }).put(body, { fetch: { signal } }));
    },

    async removeManualCertificate(certificateId) {
      await send(({ signal }) =>
        client.v1.edge.certificates({ certificateId }).delete(undefined, { fetch: { signal } })
      );
    },

    async installCertificate(certificatePem) {
      const data = await send(({ signal }) => client.v1.certificate.put({ certificatePem }, { fetch: { signal } }));
      return valid(InstalledCertificateSchema, data, "installed certificate");
    },

    logs(ref, logOptions) {
      return streamLogs(stamp(ref), logOptions);
    },

    // M5-E (lot AB): one page of a deployment's file log on the node.
    async readDeploymentLogs(ref, stream, range) {
      const data = await send(({ signal }) =>
        client.v1
          .deployments({ deploymentId: ref.deploymentId })
          .logs.get({ query: { resourceId: ref.resourceId, stream, ...range }, fetch: { signal } })
      );
      return valid(DeploymentLogPageSchema, data, "deployment logs");
    },

    // M5-G (lot AB): complete minutes of the node's edge.
    async edgeStats(since) {
      const data = await send(({ signal }) =>
        client.v1.edge.stats.get({ query: since === undefined ? {} : { since }, fetch: { signal } })
      );
      return valid(AgentEdgeStatsSchema, data, "edge statistics").items;
    },

    openTerminal(ref, terminalOptions) {
      return openRemoteTerminal({ endpoint, fetch: fetcher, requestTimeoutMs }, stamp(ref), terminalOptions);
    },
  };

  async function* streamLogs(
    ref: RuntimeResourceRef,
    logOptions: LogOptions
  ): AsyncGenerator<LogLine, void, undefined> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...ref, ...logOptions }))
      if (value !== undefined) query.set(key, String(value));
    const controller = new AbortController();
    let items: AsyncGenerator<SseItem, void, undefined> | undefined;
    try {
      let response: Response;
      try {
        response = await fetcher(`${endpoint}${AGENT_PATHS.logs}?${query}`, {
          headers: { accept: EVENT_STREAM },
          signal: controller.signal,
        });
      } catch (error) {
        throw transportError(error);
      }
      if (!response.ok) throw await problemOf(response);
      if (!response.body) throw invalidAnswer("log stream");
      items = readSse(response.body);
      for (;;) {
        let next: IteratorResult<SseItem, void>;
        try {
          // oxlint-disable-next-line no-await-in-loop -- a stream is read one line after the other
          next = await items.next();
        } catch (error) {
          throw transportError(error);
        }
        if (next.done) return;
        if (next.value.type !== "message") continue;
        yield valid(LogLineSchema, json(next.value.data, "log line"), "log line");
      }
    } finally {
      controller.abort();
      await items?.return(undefined);
    }
  }
}
