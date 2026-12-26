import {
  AcornError,
  secretRefsOf,
  type AgentDeploymentLogsQuery,
  type DeploymentLogPage,
  type DeploymentSpec,
  type LogLine,
  type LogSink,
  type LogTarget,
  type RuntimeAdapter,
  type RuntimeContext,
  type RuntimeResourceRef,
} from "@neotamia/ntacorn-contracts";
import { logFileTarget, type FileLogStore, type LogFileTarget } from "../file";
import type { BatchingForwarder } from "../forward";
import {
  compareTimestamps,
  errorFields,
  isIdleTimeout,
  noRedaction,
  sleep,
  type LogsLogger,
  type RedactLine,
  type RedactorFactory,
} from "../support";

// Collection of the file logs on the node (M5-E, M5-D, M5-F). Build output is written as the build
// prints it; runtime output is captured from Docker, attached to the deployment the resource runs
// (the last one applied on this node), redacted, written and forwarded. Lines are redacted before
// anything is written or sent: the store and the forwarders never see a secret value.

export interface LogCollectorOptions {
  store: FileLogStore;
  /** The runtime the output is read from (`logs` with `follow`). */
  runtime: Pick<RuntimeAdapter, "logs">;
  /** Forwarders of the runtime lines, each with its own buffer. */
  forwarders?: readonly BatchingForwarder[] | undefined;
  /** Lot AA's redactor, by values. Default `noRedaction`. */
  redactor?: RedactorFactory | undefined;
  /**
   * The runtime redacts the lines it reads itself (the Docker runtime with lot AA's redactor, by
   * the secrets of each container's deployment): runtime lines are then written as they come, and
   * a deployment is captured even when this process does not know its secret values. The
   * collector's redactor still covers the build lines.
   */
  runtimeRedacts?: boolean | undefined;
  /** First delay before following again once the containers stopped; doubles up to 30 s. Default 1 s. */
  retryMs?: number | undefined;
  log?: LogsLogger | undefined;
}

export interface AttachOptions {
  /**
   * Values of the deployment's secrets, for the redaction. Absent: those this process last knew
   * for the deployment; a deployment with secrets whose values are unknown is not captured, since
   * its lines could not be redacted.
   */
  secrets?: readonly string[] | undefined;
  /** Output from that time on. Default: after the last line written for the deployment. */
  since?: string | undefined;
}

export interface LogCollector {
  /** Sink of a build's output: each line redacted and appended to `build.log`. */
  buildSink(target: LogFileTarget): LogSink;
  /**
   * The deployment is now what the resource runs: its containers' output is captured until another
   * deployment of the resource is attached or the resource is detached. Prunes the resource's logs.
   */
  attach(spec: DeploymentSpec, options?: AttachOptions): Promise<void>;
  /** Stops capturing the resource (removed). Its logs stay until pruned. */
  detach(resourceId: string): Promise<void>;
  /**
   * An apply of the resource starts: its capture reads the current containers to their end but
   * follows no new ones, which belong to the deployment being applied. `unseal` after a failed apply.
   */
  seal(resourceId: string): void;
  unseal(resourceId: string): void;
  /** One page of a deployment's file log, for GET /v1/deployments/:deploymentId/logs. */
  page(deploymentId: string, query: AgentDeploymentLogsQuery): Promise<DeploymentLogPage>;
  /** Deployment captured for each resource. */
  captured(): Map<string, string>;
  /** Resolves once every line received so far is written (tests, shutdown). */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** Lines of a page without `limit` nor `tail`. */
export const DEFAULT_LOG_PAGE_LINES = 1000;
const MAX_RETRY_MS = 30_000;

interface Appender {
  push(line: LogLine): void;
  idle(): Promise<void>;
}

interface Capture {
  deploymentId: string;
  /**
   * The runtime is about to replace the containers: the current output is read to its end (the
   * old containers), but no new follow starts, which would read the new ones under this deployment.
   */
  seal(): void;
  unseal(): void;
  stop(): Promise<void>;
}

export function createLogCollector(options: LogCollectorOptions): LogCollector {
  const { store, runtime } = options;
  const forwarders = options.forwarders ?? [];
  const redactorOf = options.redactor ?? noRedaction;
  const minRetry = options.retryMs ?? 1_000;
  const log = options.log ?? (() => undefined);
  const captures = new Map<string, Capture>();
  /** Secret values by deployment, and the last ones of each resource (for its next build). */
  const secretsOf = new Map<string, readonly string[]>();
  const lastSecrets = new Map<string, readonly string[]>();
  const appenders = new Set<Promise<void>>();
  /** Attach calls by resource: only the latest one may start a capture. */
  const generations = new Map<string, number>();

  /** Lines of one target, appended in order and in batches: what arrives during a write goes with the next one. */
  function appender(target: LogFileTarget): Appender {
    let pending: LogLine[] = [];
    let chain = Promise.resolve();
    return {
      push(line) {
        pending.push(line);
        if (pending.length > 1) return;
        chain = chain.then(async () => {
          const batch = pending;
          pending = [];
          await store
            .append(target, batch)
            .catch(error =>
              log("warn", "logs.write_failed", { deploymentId: target.deploymentId, ...errorFields(error) })
            );
        });
        const tracked = chain;
        appenders.add(tracked);
        void tracked.then(() => appenders.delete(tracked));
      },
      idle: () => chain,
    };
  }

  function pruneLater(resourceId: string): void {
    void store.prune(resourceId, store.retention.revisions).then(
      removed => {
        if (removed.length > 0) log("info", "logs.pruned", { resourceId, count: removed.length });
      },
      error => log("warn", "logs.prune_failed", { resourceId, ...errorFields(error) })
    );
  }

  /**
   * Follows the resource's output from `start.since`, or again after `start.resumeAfter`, the last
   * line written before a restart of the node.
   */
  function startCapture(
    spec: DeploymentSpec,
    redact: RedactLine,
    start: { since?: string | undefined; resumeAfter?: string | undefined }
  ): Capture {
    const target: LogTarget = {
      projectId: spec.project.id,
      environmentId: spec.environment.id,
      resourceId: spec.resource.id,
      deploymentId: spec.deploymentId,
      revision: spec.revision,
    };
    const ref: RuntimeResourceRef = {
      instanceId: spec.instanceId,
      projectId: spec.project.id,
      environmentId: spec.environment.id,
      resourceId: spec.resource.id,
    };
    const writer = appender(target);
    const controller = new AbortController();
    const { signal } = controller;
    const aborted = new Promise<"aborted">(resolve => signal.addEventListener("abort", () => resolve("aborted")));
    let sealed = false;
    let resume: (() => void) | undefined;

    async function loop(): Promise<void> {
      let from = start.since ?? start.resumeAfter;
      // The last time written, and how many lines carry it: `since` has a one second resolution and
      // times a millisecond one, so a new follow repeats lines already written. Those before `last`
      // are skipped, and as many of those at `last` as were written (all of them after a restart).
      let last = start.resumeAfter;
      let atLast = start.resumeAfter === undefined ? 0 : Number.POSITIVE_INFINITY;
      let retry = minRetry;
      let failures = 0;
      while (!signal.aborted) {
        let read = false;
        let repeated = atLast;
        const output = runtime.logs(ref, { follow: true, ...(from === undefined ? {} : { since: from }) });
        const iterator = output[Symbol.asyncIterator]();
        try {
          for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- a stream is read one line after the other
            const next = await Promise.race([iterator.next(), aborted]);
            if (next === "aborted" || next.done) break;
            const line = next.value;
            if (last !== undefined && repeated > 0) {
              const order = compareTimestamps(line.at, last);
              if (order < 0) continue;
              if (order === 0) {
                repeated -= 1;
                continue;
              }
              repeated = 0;
            }
            if (line.at === last) atLast += 1;
            else {
              last = line.at;
              atLast = 1;
            }
            read = true;
            const clean: LogLine = { ...line, line: redact(line.line) };
            writer.push(clean);
            for (const forwarder of forwarders) forwarder.write({ ...clean, target });
          }
          failures = 0;
        } catch (error) {
          if (isIdleTimeout(error)) read = true;
          else if (failures++ === 0)
            log("warn", "logs.capture_failed", { deploymentId: spec.deploymentId, ...errorFields(error) });
        } finally {
          // Not awaited: a follow without output only ends with its containers.
          void Promise.resolve(iterator.return?.()).catch(() => undefined);
        }
        // oxlint-disable-next-line no-await-in-loop -- waits until the apply that sealed it failed
        while (sealed && !signal.aborted) await new Promise<void>(wake => (resume = wake));
        if (signal.aborted) break;
        // The containers stopped, restarted or are not there yet: follow again after the last line.
        from = last ?? from;
        retry = read ? minRetry : Math.min(retry * 2, MAX_RETRY_MS);
        // oxlint-disable-next-line no-await-in-loop -- waits before following again
        await sleep(retry, signal);
      }
    }

    signal.addEventListener("abort", () => resume?.(), { once: true });
    const running = loop();
    return {
      deploymentId: spec.deploymentId,
      seal() {
        sealed = true;
      },
      unseal() {
        sealed = false;
        resume?.();
      },
      async stop() {
        controller.abort();
        await running;
        await writer.idle();
      },
    };
  }

  return {
    buildSink(input) {
      // Callers pass whole build requests: only the target goes on.
      const target = logFileTarget(input);
      const redact = redactorOf(lastSecrets.get(target.resourceId) ?? []);
      const writer = appender(target);
      void store.ensure(target).then(
        () => pruneLater(target.resourceId),
        error => log("warn", "logs.write_failed", { deploymentId: target.deploymentId, ...errorFields(error) })
      );
      return {
        write(line) {
          writer.push({ at: new Date().toISOString(), stream: "build", line: redact(line) });
        },
      };
    },

    async attach(spec, attachOptions = {}) {
      const resourceId = spec.resource.id;
      if (attachOptions.secrets) secretsOf.set(spec.deploymentId, attachOptions.secrets);
      const current = captures.get(resourceId);
      if (current?.deploymentId === spec.deploymentId) {
        // The same deployment applied again: its containers are its own.
        current.unseal();
        return;
      }
      const generation = (generations.get(resourceId) ?? 0) + 1;
      generations.set(resourceId, generation);
      captures.delete(resourceId);
      await current?.stop();
      const values = attachOptions.secrets ?? (secretRefsOf(spec).length === 0 ? [] : secretsOf.get(spec.deploymentId));
      if (values === undefined) {
        log("warn", "logs.capture_skipped", { deploymentId: spec.deploymentId, reason: "secrets_unknown" });
        return;
      }
      if (values) lastSecrets.set(resourceId, values);
      await store.ensure({
        projectId: spec.project.id,
        environmentId: spec.environment.id,
        resourceId,
        deploymentId: spec.deploymentId,
        revision: spec.revision,
      });
      pruneLater(resourceId);
      const start =
        attachOptions.since === undefined
          ? { resumeAfter: await store.lastLineAt(spec.deploymentId, { resourceId }) }
          : { since: attachOptions.since };
      // Another attach of the resource started meanwhile: the latest one wins.
      if (generations.get(resourceId) !== generation) return;
      // A runtime that redacts its lines must not see them masked twice.
      const redact = options.runtimeRedacts ? (line: string) => line : redactorOf(values ?? []);
      captures.set(resourceId, startCapture(spec, redact, start));
    },

    async detach(resourceId) {
      const current = captures.get(resourceId);
      captures.delete(resourceId);
      generations.set(resourceId, (generations.get(resourceId) ?? 0) + 1);
      lastSecrets.delete(resourceId);
      await current?.stop();
    },

    async page(deploymentId, query) {
      if (query.tail !== undefined && (query.offset !== undefined || query.limit !== undefined))
        throw new AcornError("VALIDATION_ERROR", "`tail` excludes `offset` and `limit`");
      const items: LogLine[] = [];
      const lookup = { resourceId: query.resourceId };
      if (query.tail !== undefined) {
        for await (const line of store.read(deploymentId, query.stream, { tail: query.tail }, lookup)) items.push(line);
        return { items };
      }
      const offset = query.offset ?? 0;
      const limit = query.limit ?? DEFAULT_LOG_PAGE_LINES;
      for await (const line of store.read(deploymentId, query.stream, { offset, limit: limit + 1 }, lookup))
        items.push(line);
      if (items.length <= limit) return { items };
      return { items: items.slice(0, limit), nextOffset: offset + limit };
    },

    seal(resourceId) {
      captures.get(resourceId)?.seal();
    },

    unseal(resourceId) {
      captures.get(resourceId)?.unseal();
    },

    captured() {
      return new Map([...captures].map(([resourceId, capture]) => [resourceId, capture.deploymentId]));
    },

    async idle() {
      while (appenders.size > 0) await Promise.all(appenders);
      await store.idle();
    },

    async close() {
      const running = [...captures.values()];
      captures.clear();
      await Promise.all(running.map(capture => capture.stop()));
      await this.idle();
    },
  };
}

/** Values of the deployment's secrets, through the frozen resolver; undefined when they cannot be known. */
async function secretValues(spec: DeploymentSpec, ctx: RuntimeContext): Promise<string[] | undefined> {
  const refs = secretRefsOf(spec);
  if (refs.length === 0) return [];
  const resolver = ctx.resolveSecret;
  if (!resolver) return undefined;
  try {
    return await Promise.all(refs.map(entry => resolver.resolve(entry.ref)));
  } catch {
    return undefined;
  }
}

/**
 * The runtime with log capture: a successful `apply` attaches the deployment (output from the start
 * of the apply), `reconcile` attaches the active deployments (after a restart of the node), and
 * `remove` detaches the resource. Everything else goes through unchanged.
 */
export function captureRuntimeLogs(
  runtime: RuntimeAdapter,
  collector: LogCollector,
  log: LogsLogger = () => undefined
): RuntimeAdapter {
  const attach = (spec: DeploymentSpec, options: AttachOptions) =>
    void collector
      .attach(spec, options)
      .catch(error => log("warn", "logs.capture_failed", { deploymentId: spec.deploymentId, ...errorFields(error) }));
  return {
    kind: runtime.kind,
    capabilities: () => runtime.capabilities(),
    async apply(spec, ctx) {
      const since = new Date().toISOString();
      collector.seal(spec.resource.id);
      let result: Awaited<ReturnType<RuntimeAdapter["apply"]>>;
      try {
        result = await runtime.apply(spec, ctx);
      } catch (error) {
        // The previous containers may still run: their deployment keeps its capture.
        collector.unseal(spec.resource.id);
        throw error;
      }
      attach(spec, { secrets: await secretValues(spec, ctx), since });
      return result;
    },
    verify: (spec, ctx) => runtime.verify(spec, ctx),
    status: ref => runtime.status(ref),
    restart: ref => runtime.restart(ref),
    stop: ref => runtime.stop(ref),
    async remove(ref, options) {
      await runtime.remove(ref, options);
      await collector.detach(ref.resourceId);
    },
    logs: (ref, options) => runtime.logs(ref, options),
    async reconcile(desired, ctx) {
      const report = await runtime.reconcile(desired, ctx);
      for (const spec of desired.deployments) attach(spec, {});
      return report;
    },
  };
}
