import {
  HEALTHCHECK_TIMING_DEFAULTS,
  LABEL_PREFIX,
  parseDuration,
  type HealthCheckSpec,
} from "@neotamia/ntacorn-contracts";
import { engineStep, type EngineClient, type Labels } from "../engine";

// Health verification. `command` checks rely on the health status Docker computes from the
// healthcheck the emitter wrote; `http` and `tcp` checks run in an ephemeral busybox container
// attached to the resource network, which reaches the service through its alias exactly as a
// neighbour would. Nothing is ever published on the host.

/** busybox 1.37.0 (multi-arch index), pinned by digest so that probes stay reproducible. */
export const PROBE_IMAGE = "busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";
export const PROBE_LABEL = `${LABEL_PREFIX}.probe`;
/** Time a probe container gets to start on top of the check timeout. */
const PROBE_START_GRACE_MS = 10_000;
const POLL_MS = 500;

export interface HealthTiming {
  intervalMs: number;
  timeoutMs: number;
  startPeriodMs: number;
  retries: number;
}

export function healthTiming(check: HealthCheckSpec): HealthTiming {
  return {
    intervalMs: parseDuration(check.interval ?? HEALTHCHECK_TIMING_DEFAULTS.interval),
    timeoutMs: parseDuration(check.timeout ?? HEALTHCHECK_TIMING_DEFAULTS.timeout),
    startPeriodMs: parseDuration(check.startPeriod ?? HEALTHCHECK_TIMING_DEFAULTS.startPeriod),
    retries: check.retries ?? HEALTHCHECK_TIMING_DEFAULTS.retries,
  };
}

/** Resolves after `ms`, or rejects with the abort reason. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type NetworkCheck = Extract<HealthCheckSpec, { type: "http" | "tcp" }>;

/** Busybox command of one attempt. Arguments are passed as is, never through a shell. */
export function probeCommand(check: NetworkCheck, host: string, port: number, timeoutMs: number): string[] {
  const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  if (check.type === "tcp") return ["nc", "-z", "-w", seconds, host, String(port)];
  return ["wget", "-S", "-q", "-O", "/dev/null", "-T", seconds, `http://${host}:${port}${check.path}`];
}

/** Last HTTP status line printed by `wget -S` (after redirects). */
export function parseHttpStatus(output: string): number | undefined {
  const matches = [...output.matchAll(/HTTP\/[0-9.]+ (\d{3})/g)];
  const last = matches.at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
}

export interface ProbeOutcome {
  ok: boolean;
  message: string;
}

export function probeOutcome(check: NetworkCheck, exitCode: number, output: string): ProbeOutcome {
  if (check.type === "tcp")
    return exitCode === 0
      ? { ok: true, message: "port open" }
      : { ok: false, message: "connection refused or timed out" };
  const status = parseHttpStatus(output);
  if (status === undefined) return { ok: false, message: "no HTTP answer" };
  const ok = check.expectStatus === undefined ? status >= 200 && status < 400 : status === check.expectStatus;
  return { ok, message: `HTTP ${status}` };
}

export interface ProbeRunner {
  /** Runs one attempt in a fresh container and removes it, whatever happens. */
  run(input: { network: string; command: string[]; labels: Labels; timeoutMs: number; signal: AbortSignal }): Promise<{
    exitCode: number;
    output: string;
  }>;
}

export function createProbeRunner(engine: EngineClient, image = PROBE_IMAGE): ProbeRunner {
  let pulled: Promise<void> | undefined;
  const ensureImage = (signal: AbortSignal) => {
    pulled ??= (async () => {
      if (await engine.inspectImage(image)) return;
      await engineStep("HEALTHCHECK_FAILED", "Could not pull the probe image", { image }, () =>
        engine.pullImage(image, signal)
      );
    })().catch(error => {
      pulled = undefined;
      throw error;
    });
    return pulled;
  };

  return {
    async run({ network, command, labels, timeoutMs, signal }) {
      await ensureImage(signal);
      const name = `acorn-probe-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const { Id } = await engineStep("HEALTHCHECK_FAILED", "Could not create the probe container", { network }, () =>
        engine.createContainer(name, {
          Image: image,
          Cmd: command,
          Labels: { ...labels, [PROBE_LABEL]: "true" },
          HostConfig: { NetworkMode: network },
        })
      );
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + PROBE_START_GRACE_MS)]);
      try {
        await engineStep("HEALTHCHECK_FAILED", "Could not start the probe container", { network }, () =>
          engine.startContainer(Id)
        );
        let exitCode: number;
        try {
          exitCode = (await engine.waitContainer(Id, deadline)).StatusCode;
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          if (deadline.aborted) return { exitCode: -1, output: "probe timed out" };
          throw error;
        }
        const lines: string[] = [];
        for await (const chunk of engine.containerLogs(Id, { stdout: true, stderr: true })) lines.push(chunk.line);
        return { exitCode, output: lines.join("\n") };
      } finally {
        // Best effort: a probe left behind carries the instance labels and reconcile removes it.
        await engine.removeContainer(Id, { force: true }).catch(() => undefined);
      }
    },
  };
}

export interface ServiceHealth {
  healthy: boolean;
  message: string;
}

/** Fails when the container stopped or restarted: a crash loop is never healthy. */
async function containerProblem(engine: EngineClient, id: string, restarts: number): Promise<string | undefined> {
  const inspect = await engine.inspectContainer(id);
  if (!inspect) return "container disappeared";
  if (!inspect.State.Running || inspect.State.Restarting) return `container is ${inspect.State.Status}`;
  if ((inspect.RestartCount ?? 0) > restarts) return "container restarted";
  return undefined;
}

/** `command` checks: waits for Docker's health status within the time the check allows. */
export async function waitDockerHealth(
  engine: EngineClient,
  id: string,
  timing: HealthTiming,
  signal: AbortSignal
): Promise<ServiceHealth> {
  const budget = timing.startPeriodMs + (timing.intervalMs + timing.timeoutMs) * (Math.max(1, timing.retries) + 1);
  const deadline = Date.now() + budget + POLL_MS * 4;
  for (;;) {
    const inspect = await engine.inspectContainer(id);
    if (!inspect) return { healthy: false, message: "container disappeared" };
    const health = inspect.State.Health?.Status;
    if (health === undefined || health === "none")
      return { healthy: false, message: "the container has no Docker health check" };
    if (health === "healthy") return { healthy: true, message: "healthy" };
    if (health === "unhealthy") return { healthy: false, message: "Docker reports the container unhealthy" };
    if (!inspect.State.Running) return { healthy: false, message: `container is ${inspect.State.Status}` };
    if (Date.now() > deadline) return { healthy: false, message: "health check timed out" };
    await sleep(POLL_MS, signal);
  }
}

/**
 * `http` and `tcp` checks with Docker's semantics: failures during the start period do not count,
 * then `retries` consecutive failures mark the service unhealthy.
 */
export async function waitProbeHealth(input: {
  engine: EngineClient;
  probes: ProbeRunner;
  containerId: string;
  check: NetworkCheck;
  network: string;
  host: string;
  port: number;
  labels: Labels;
  signal: AbortSignal;
}): Promise<ServiceHealth> {
  const timing = healthTiming(input.check);
  const command = probeCommand(input.check, input.host, input.port, timing.timeoutMs);
  const started = Date.now();
  const restarts = (await input.engine.inspectContainer(input.containerId))?.RestartCount ?? 0;
  let failures = 0;
  let last = "no attempt";
  for (;;) {
    const problem = await containerProblem(input.engine, input.containerId, restarts);
    if (problem) return { healthy: false, message: problem };
    const attempt = await input.probes.run({
      network: input.network,
      command,
      labels: input.labels,
      timeoutMs: timing.timeoutMs,
      signal: input.signal,
    });
    const outcome = probeOutcome(input.check, attempt.exitCode, attempt.output);
    if (outcome.ok) return { healthy: true, message: outcome.message };
    last = outcome.message;
    if (Date.now() - started >= timing.startPeriodMs) failures += 1;
    if (failures >= Math.max(1, timing.retries)) return { healthy: false, message: last };
    await sleep(timing.intervalMs, input.signal);
  }
}

/** No health check: the container must still run, without restart, after the start-up delay. */
export async function waitRunning(
  engine: EngineClient,
  id: string,
  delayMs: number,
  signal: AbortSignal
): Promise<ServiceHealth> {
  const restarts = (await engine.inspectContainer(id))?.RestartCount ?? 0;
  const deadline = Date.now() + delayMs;
  while (Date.now() < deadline) {
    const problem = await containerProblem(engine, id, restarts);
    if (problem) return { healthy: false, message: problem };
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
  }
  const problem = await containerProblem(engine, id, restarts);
  return problem ? { healthy: false, message: problem } : { healthy: true, message: "running" };
}
