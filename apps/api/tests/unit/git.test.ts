import { describe, expect, test } from "bun:test";
import { AcornError, type NormalizedGitEvent } from "@neotamia/ntacorn-contracts";
import { createEventBus } from "@neotamia/ntacorn-core";
import {
  createFakeGitProvider,
  createFakeStatusReporter,
  createMemoryDeploymentStore,
} from "@neotamia/ntacorn-test-utils";
import { createGitService } from "@/control-plane/git";
import { createMemoryGitEventQueue, decodeGitEventJob, type GitEventQueue } from "@/git/queue";
import { createStatusReporting, isTransientGitError, primaryDomain } from "@/git/reporting";
import { createMemoryManifestStateStore } from "@/git/states";
import { createGitWorker } from "@/git/worker";

const SHA = "a".repeat(40);
const ids = {
  projectId: "0194d2f0-0000-7000-8000-000000000001",
  environmentId: "0194d2f0-0000-7000-8000-000000000002",
  resourceId: "0194d2f0-0000-7000-8000-000000000003",
};

const push = (deliveryId: string): NormalizedGitEvent => ({
  type: "push",
  provider: "github",
  deliveryId,
  installationId: 7,
  repository: { repoId: 42, owner: "neotamia", repo: "sample-app" },
  ref: "refs/heads/main",
  branch: "main",
  headSha: SHA,
  deleted: false,
});

describe("status reporting (NTA-19)", () => {
  async function setup(
    environment: { kind: "permanent" | "preview"; slug: string; pullRequest?: number },
    edgeHttpsPort?: number
  ) {
    const bus = createEventBus();
    const store = createMemoryDeploymentStore();
    const reporter = createFakeStatusReporter();
    const logged: string[] = [];
    const record = await store.enqueue({
      resourceId: ids.resourceId,
      trigger: "git_push",
      triggeredBy: "github",
      sourceRef: { kind: "git", url: "https://github.com/neotamia/sample-app", ref: "refs/heads/main", commitSha: SHA },
    });
    const repositories = {
      environments: {
        findById: async () => ({
          id: ids.environmentId,
          kind: environment.kind,
          slug: environment.slug,
          ...(environment.pullRequest ? { preview: { pullRequest: environment.pullRequest, ref: "r", sha: SHA } } : {}),
        }),
      },
      domains: {
        listByResource: async () => [
          { host: "custom.example.com", origin: "custom", primary: false },
          { host: "web-production-shop.ntacorn.localhost", origin: "platform", primary: false },
        ],
      },
    };
    const reporting = createStatusReporting({
      bus,
      store,
      repositories: repositories as never,
      reporter,
      log: (_level, event) => logged.push(event),
      edgeHttpsPort,
    });
    const ref = { ...ids, deploymentId: record.id, revision: record.revision };
    return { bus, store, reporter, reporting, record, ref, logged };
  }

  test("follows a deployment from Git: started, in_progress, success with the primary URL", async () => {
    const { bus, reporter, reporting, record, ref } = await setup({ kind: "permanent", slug: "production" });
    await bus.emit("deployment.queued", { ...ref, trigger: "git_push" });
    await bus.emit("deployment.status_changed", { ...ref, from: "queued", to: "preparing" });
    await bus.emit("deployment.succeeded", ref);
    await reporting.idle();
    expect(reporter.starts).toEqual([{ deploymentId: record.id, environmentName: "production", transient: false }]);
    expect(reporter.updates).toEqual([
      { deploymentId: record.id, state: "in_progress" },
      { deploymentId: record.id, state: "success", environmentUrl: "https://web-production-shop.ntacorn.localhost" },
    ]);
  });

  test("the environment URL keeps the edge port when it is not 443 (NTA-101)", async () => {
    const { bus, reporter, reporting, record, ref } = await setup({ kind: "permanent", slug: "production" }, 18681);
    await bus.emit("deployment.queued", { ...ref, trigger: "git_push" });
    await bus.emit("deployment.succeeded", ref);
    await reporting.idle();
    expect(reporter.updates.at(-1)).toEqual({
      deploymentId: record.id,
      state: "success",
      environmentUrl: "https://web-production-shop.ntacorn.localhost:18681",
    });
  });

  test("a preview reports to preview/pr-<n>, transient; a failure reports failure", async () => {
    const { bus, reporter, reporting, record, ref } = await setup({ kind: "preview", slug: "pr-3", pullRequest: 3 });
    await bus.emit("deployment.queued", { ...ref, trigger: "pull_request" });
    await bus.emit("deployment.failed", { ...ref, errorCode: "BUILD_FAILED" });
    await reporting.idle();
    expect(reporter.starts).toEqual([{ deploymentId: record.id, environmentName: "preview/pr-3", transient: true }]);
    expect(reporter.states(record.id)).toEqual(["started", "failure"]);
  });

  test("deployments that do not come from Git are not reported", async () => {
    const { bus, reporter, reporting, ref } = await setup({ kind: "permanent", slug: "production" });
    await bus.emit("deployment.queued", { ...ref, trigger: "cli" });
    await reporting.idle();
    expect(reporter.starts).toEqual([]);
  });

  test("a reporter error is logged and never reaches the publisher (subscriber isolation)", async () => {
    const { bus, reporter, reporting, record, ref, logged } = await setup({ kind: "permanent", slug: "production" });
    reporter.failWith = new Error("GitHub is down");
    await bus.emit("deployment.queued", { ...ref, trigger: "git_push" });
    await bus.emit("deployment.succeeded", ref);
    await reporting.idle();
    expect(reporter.states(record.id)).toEqual(["started", "success"]);
    expect(logged).toEqual(["git.report_failed", "git.report_failed"]);
    reporting.stop();
  });

  test("the primary domain wins, then the platform one", () => {
    const domains = [
      { host: "a.example", origin: "custom", primary: false },
      { host: "b.example", origin: "platform", primary: false },
    ] as never[];
    expect(primaryDomain(domains)?.host).toBe("b.example");
    expect(primaryDomain([...domains, { host: "c.example", origin: "custom", primary: true } as never])?.host).toBe(
      "c.example"
    );
  });
});

describe("webhook intake (I31)", () => {
  function service(options: { queue?: GitEventQueue } = {}) {
    const provider = createFakeGitProvider();
    const recorded = new Set<string>();
    const released: string[] = [];
    const queue = options.queue ?? createMemoryGitEventQueue();
    const bus = createEventBus();
    const received: string[] = [];
    bus.on("git.event.received", payload => {
      received.push(payload.deliveryId);
    });
    const git = createGitService(
      {
        repositories: {
          webhookDeliveries: {
            record: async ({ deliveryId }: { deliveryId: string }) => {
              if (recorded.has(deliveryId)) return false;
              recorded.add(deliveryId);
              return true;
            },
            release: async (deliveryId: string) => {
              recorded.delete(deliveryId);
              released.push(deliveryId);
            },
          },
        },
        git: { provider, setup: {}, events: queue, states: createMemoryManifestStateStore() },
        bus,
        log: () => undefined,
      } as never,
      {} as never,
      { engine: {}, previews: {} } as never
    );
    return { git, provider, queue, released, received };
  }

  test("verifies, records, queues and answers accepted; a redelivery queues nothing", async () => {
    const { git, provider, queue, received } = service();
    const request = provider.request([push("delivery-1")]);
    expect(await git.receiveWebhook(request)).toEqual({ status: "accepted" });
    expect(await git.receiveWebhook(provider.request([push("delivery-1")]))).toEqual({ status: "accepted" });
    const memory = queue as ReturnType<typeof createMemoryGitEventQueue>;
    expect(memory.jobs.map(job => job.deliveryId)).toEqual(["delivery-1"]);
    expect(received).toEqual(["delivery-1"]);
  });

  test("an invalid signature is WEBHOOK_SIGNATURE_INVALID and records nothing", async () => {
    const { git, provider, queue } = service();
    const error = await git
      .receiveWebhook(provider.request([push("forged")], { signature: `sha256=${"0".repeat(64)}` }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcornError);
    expect((error as AcornError).code).toBe("WEBHOOK_SIGNATURE_INVALID");
    expect((queue as ReturnType<typeof createMemoryGitEventQueue>).jobs).toEqual([]);
    // Not recorded: the genuine delivery of that id is still handled.
    expect(await git.receiveWebhook(provider.request([push("forged")]))).toEqual({ status: "accepted" });
  });

  test("a delivery that cannot be queued is released for GitHub's redelivery", async () => {
    const failing: GitEventQueue = {
      enqueue: async () => {
        throw new Error("redis down");
      },
      next: async () => null,
      close: () => undefined,
    };
    const { git, provider, released } = service({ queue: failing });
    const error = await git.receiveWebhook(provider.request([push("lost")])).catch((caught: unknown) => caught);
    expect((error as AcornError).code).toBe("RUNTIME_UNAVAILABLE");
    expect(released).toEqual(["lost"]);
  });

  test("an event without action for NTAcorn (ping) is accepted and not queued", async () => {
    const { git, provider, queue } = service();
    const request = provider.request([]);
    expect(await git.receiveWebhook(request)).toEqual({ status: "accepted" });
    expect((queue as ReturnType<typeof createMemoryGitEventQueue>).jobs).toEqual([]);
  });
});

describe("Git worker", () => {
  test("handles queued events in order; retries a provider outage, then gives up", async () => {
    const queue = createMemoryGitEventQueue();
    const handled: string[] = [];
    const logged: string[] = [];
    let outages = 5;
    const worker = createGitWorker({
      queue,
      async handle(event) {
        if (event.deliveryId === "outage" && outages-- > 0)
          throw new AcornError("INTERNAL_ERROR", "GitHub is unavailable", { retryable: true });
        if (event.deliveryId === "broken") throw new AcornError("VALIDATION_ERROR", "Broken");
        handled.push(event.deliveryId);
      },
      pollCi: async () => undefined,
      sweepPreviews: async () => undefined,
      purgeDeliveries: async () => undefined,
      attempts: 3,
      retryDelayMs: 1,
      log: (_level, event) => logged.push(event),
    });
    worker.start();
    for (const id of ["first", "outage", "broken", "last"])
      await queue.enqueue({ deliveryId: id, event: "push", events: [push(id)] });
    const deadline = Date.now() + 2_000;
    while (!handled.includes("last") && Date.now() < deadline) await Bun.sleep(5);
    await worker.stop();
    expect(handled).toEqual(["first", "last"]);
    expect(logged.filter(event => event === "git.event_retried")).toHaveLength(2);
    expect(logged.filter(event => event === "git.event_failed")).toHaveLength(2);
  });

  test("transient errors are the provider outages only", () => {
    expect(isTransientGitError(new AcornError("GIT_PROVIDER_UNAVAILABLE", "down"))).toBe(true);
    expect(isTransientGitError(new AcornError("INTERNAL_ERROR", "down", { retryable: true }))).toBe(true);
    expect(isTransientGitError(new AcornError("INTERNAL_ERROR", "bug"))).toBe(false);
    expect(isTransientGitError(new AcornError("REPOSITORY_NOT_ACCESSIBLE", "gone"))).toBe(false);
    expect(isTransientGitError(new Error("plain"))).toBe(false);
  });

  test("a queued job is read back only when it is one", () => {
    const job = { deliveryId: "d", event: "push", events: [push("d")] };
    expect(decodeGitEventJob(JSON.stringify(job))).toEqual(job);
    expect(decodeGitEventJob("not json")).toBeNull();
    expect(decodeGitEventJob(JSON.stringify({ ...job, events: [{ type: "unknown" }] }))).toBeNull();
  });
});

describe("manifest states", () => {
  test("a state is spent once and expires", async () => {
    const states = createMemoryManifestStateStore();
    const { state, expiresAt } = await states.issue();
    expect(state.length).toBeGreaterThanOrEqual(43);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await states.take(state)).toBe(true);
    expect(await states.take(state)).toBe(false);
    const short = await states.issue(1);
    await Bun.sleep(5);
    expect(await states.take(short.state)).toBe(false);
    expect(await states.take("never-issued")).toBe(false);
  });
});
