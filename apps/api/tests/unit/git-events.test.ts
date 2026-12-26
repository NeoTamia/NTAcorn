import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createEventBus } from "@neotamia/ntacorn-core";
import { logGitEvents } from "@/git/events";
import { log } from "@/logger";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const ids = {
  projectId: "00000000-0000-4000-8000-000000000001",
  environmentId: "00000000-0000-4000-8000-000000000002",
  resourceId: "00000000-0000-4000-8000-000000000003",
  pendingTriggerId: "00000000-0000-4000-8000-000000000004",
  triggerId: "00000000-0000-4000-8000-000000000005",
  deploymentId: "00000000-0000-4000-8000-000000000006",
};

let restore: (() => void) | undefined;
afterEach(() => restore?.());

/** The API log lines written while `act` runs, parsed, without their time. */
async function logged(act: (bus: ReturnType<typeof createEventBus>) => Promise<void>) {
  const lines: string[] = [];
  const info = spyOn(console, "info").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  restore = () => info.mockRestore();
  const bus = createEventBus();
  const stop = logGitEvents(bus, log);
  await act(bus);
  stop();
  await bus.emit("preview.created", { ...ids, slug: "pr-9", pullRequest: 9 });
  return lines.map(line => {
    const { time, ...fields } = JSON.parse(line) as Record<string, unknown>;
    expect(time).toBeString();
    return fields;
  });
}

describe("M3 bus events in the API log (NTA-94)", () => {
  test("each event is one structured line of ids, refs and causes", async () => {
    const lines = await logged(async bus => {
      await bus.emit("git.event.received", {
        provider: "github",
        deliveryId: "d-1",
        event: "push",
        installationId: 42,
        repoId: 7,
      });
      await bus.emit("trigger.pending", {
        pendingTriggerId: ids.pendingTriggerId,
        resourceId: ids.resourceId,
        environmentId: ids.environmentId,
        commitSha: SHA,
        ref: "refs/heads/main",
        reason: "push",
        waitingFor: "ci",
      });
      await bus.emit("trigger.fired", {
        resourceId: ids.resourceId,
        pendingTriggerId: ids.pendingTriggerId,
        triggerId: ids.triggerId,
        deploymentId: ids.deploymentId,
        commitSha: SHA,
        ref: "refs/tags/v1.0.0",
        reason: "tag",
      });
      await bus.emit("trigger.dropped", {
        pendingTriggerId: ids.pendingTriggerId,
        resourceId: ids.resourceId,
        prNumber: 3,
        commitSha: SHA,
        ref: "refs/pull/3/head",
        reason: "pull_request",
        cause: "ci_failed",
      });
      await bus.emit("preview.created", { ...ids, slug: "pr-3", pullRequest: 3 });
      await bus.emit("preview.destroyed", { ...ids, slug: "pr-3", pullRequest: 3, cause: "expired" });
    });
    const base = { level: "info", service: "api" };
    expect(lines).toEqual([
      {
        ...base,
        event: "git.event.received",
        provider: "github",
        deliveryId: "d-1",
        gitEvent: "push",
        installationId: 42,
        repoId: 7,
      },
      {
        ...base,
        event: "trigger.pending",
        pendingTriggerId: ids.pendingTriggerId,
        resourceId: ids.resourceId,
        environmentId: ids.environmentId,
        ref: "refs/heads/main",
        commitSha: SHA,
        reason: "push",
        waitingFor: "ci",
      },
      {
        ...base,
        event: "trigger.fired",
        pendingTriggerId: ids.pendingTriggerId,
        triggerId: ids.triggerId,
        resourceId: ids.resourceId,
        deploymentId: ids.deploymentId,
        ref: "refs/tags/v1.0.0",
        commitSha: SHA,
        reason: "tag",
      },
      {
        ...base,
        event: "trigger.dropped",
        pendingTriggerId: ids.pendingTriggerId,
        resourceId: ids.resourceId,
        pullRequest: 3,
        ref: "refs/pull/3/head",
        commitSha: SHA,
        reason: "pull_request",
        cause: "ci_failed",
      },
      {
        ...base,
        event: "preview.created",
        projectId: ids.projectId,
        environmentId: ids.environmentId,
        slug: "pr-3",
        pullRequest: 3,
      },
      {
        ...base,
        event: "preview.destroyed",
        projectId: ids.projectId,
        environmentId: ids.environmentId,
        slug: "pr-3",
        pullRequest: 3,
        cause: "expired",
      },
    ]);
  });

  test("a field outside the list never reaches the log", async () => {
    const lines = await logged(async bus => {
      // A payload carrying more than its schema, as a later contract or a careless publisher might.
      const payload = { provider: "github", deliveryId: "d-2", event: "ping", body: '{"secret":"x"}' } as const;
      await bus.emit("git.event.received", payload as never);
    });
    expect(lines).toEqual([
      {
        level: "info",
        service: "api",
        event: "git.event.received",
        provider: "github",
        deliveryId: "d-2",
        gitEvent: "ping",
      },
    ]);
  });
});
