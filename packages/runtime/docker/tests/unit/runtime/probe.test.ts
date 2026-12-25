import { describe, expect, test } from "bun:test";
import {
  PROBE_IMAGE,
  PROBE_LABEL,
  createProbeRunner,
  parseHttpStatus,
  probeCommand,
  probeOutcome,
  waitDockerHealth,
  waitProbeHealth,
  waitRunning,
} from "@/probe";
import { createFakeEngine } from "./support/fake-engine";

const signal = new AbortController().signal;
const http = { type: "http" as const, path: "/health" };
const fast = { interval: "10ms", timeout: "1s", startPeriod: "0s", retries: 2 };

describe("probe commands", () => {
  test("builds busybox commands without a shell", () => {
    expect(probeCommand(http, "web.production", 80, 5000)).toEqual([
      "wget",
      "-S",
      "-q",
      "-O",
      "/dev/null",
      "-T",
      "5",
      "http://web.production:80/health",
    ]);
    expect(probeCommand({ type: "tcp", port: 5432 }, "db.production", 5432, 2500)).toEqual([
      "nc",
      "-z",
      "-w",
      "3",
      "db.production",
      "5432",
    ]);
  });

  test("reads the last HTTP status after redirects", () => {
    expect(parseHttpStatus("  HTTP/1.1 301 Moved\n  Location: /x\n  HTTP/1.1 200 OK")).toBe(200);
    expect(parseHttpStatus("wget: bad address 'web'")).toBeUndefined();
  });

  test("accepts 2xx and 3xx unless a status is expected", () => {
    expect(probeOutcome(http, 0, "HTTP/1.1 204 No Content").ok).toBe(true);
    expect(probeOutcome(http, 1, "wget: server returned error: HTTP/1.1 404 Not Found").ok).toBe(false);
    expect(probeOutcome({ ...http, expectStatus: 404 }, 1, "HTTP/1.1 404 Not Found").ok).toBe(true);
    expect(probeOutcome({ type: "tcp", port: 1 }, 1, "")).toEqual({
      ok: false,
      message: "connection refused or timed out",
    });
  });
});

describe("probe runner", () => {
  test("pulls the pinned image once and removes its containers", async () => {
    const engine = createFakeEngine();
    engine.networks.set("acorn-e-1", { Id: "n", Name: "acorn-e-1", Labels: {} });
    engine.onStart = container =>
      container.Labels[PROBE_LABEL] ? { exitCode: 0, output: "HTTP/1.1 200 OK" } : undefined;
    const probes = createProbeRunner(engine);
    const input = { network: "acorn-e-1", command: ["true"], labels: { a: "b" }, timeoutMs: 1000, signal };
    expect(await probes.run(input)).toEqual({ exitCode: 0, output: "HTTP/1.1 200 OK" });
    await probes.run(input);
    expect(engine.calls.filter(call => call === `image pull ${PROBE_IMAGE}`)).toHaveLength(1);
    expect(engine.containers.size).toBe(0);
  });
});

describe("health waits", () => {
  test("counts consecutive probe failures after the start period", async () => {
    const engine = createFakeEngine();
    const app = engine.addContainer({ Name: "app" });
    let attempts = 0;
    const result = await waitProbeHealth({
      engine,
      probes: {
        run: async () => {
          attempts += 1;
          return { exitCode: 1, output: "HTTP/1.1 503 Service Unavailable" };
        },
      },
      containerId: app.Id,
      check: { ...http, ...fast },
      network: "n",
      host: "web",
      port: 80,
      labels: {},
      signal,
    });
    expect(result).toEqual({ healthy: false, message: "HTTP 503" });
    expect(attempts).toBe(2);
  });

  test("succeeds as soon as one probe answers", async () => {
    const engine = createFakeEngine();
    const app = engine.addContainer({ Name: "app" });
    let attempts = 0;
    const result = await waitProbeHealth({
      engine,
      probes: {
        run: async () => {
          attempts += 1;
          return attempts < 2 ? { exitCode: 1, output: "" } : { exitCode: 0, output: "HTTP/1.1 200 OK" };
        },
      },
      containerId: app.Id,
      check: { ...http, ...fast },
      network: "n",
      host: "web",
      port: 80,
      labels: {},
      signal,
    });
    expect(result.healthy).toBe(true);
  });

  test("follows Docker health for command checks", async () => {
    const engine = createFakeEngine();
    const app = engine.addContainer({ Name: "app", health: "starting" });
    setTimeout(() => (app.health = "unhealthy"), 50);
    const timing = { intervalMs: 10, timeoutMs: 10, startPeriodMs: 0, retries: 1 };
    expect(await waitDockerHealth(engine, app.Id, timing, signal)).toMatchObject({ healthy: false });
    const plain = engine.addContainer({ Name: "plain" });
    expect((await waitDockerHealth(engine, plain.Id, timing, signal)).message).toContain("no Docker health check");
  });

  test("fails a service without health check that stops during the start-up delay", async () => {
    const engine = createFakeEngine();
    const app = engine.addContainer({ Name: "app" });
    expect(await waitRunning(engine, app.Id, 20, signal)).toEqual({ healthy: true, message: "running" });
    setTimeout(() => (app.status = "exited"), 10);
    expect(await waitRunning(engine, app.Id, 2000, signal)).toEqual({ healthy: false, message: "container is exited" });
  });

  test("stops waiting when the signal aborts", async () => {
    const engine = createFakeEngine();
    const app = engine.addContainer({ Name: "app" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled")), 10);
    await expect(waitRunning(engine, app.Id, 10_000, controller.signal)).rejects.toThrow("cancelled");
  });
});
