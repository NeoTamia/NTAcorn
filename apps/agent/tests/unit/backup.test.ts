import { describe, expect, test } from "bun:test";
import { LABELS, type BackupTransfer, type StartOperationBody } from "@neotamia/ntacorn-contracts";
import {
  createFakeRuntime,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { createOperationRunner } from "@/operations/runner";

// The `backup` operation (lot AD): the agent runs the transfer on its node, its subjects labelled
// with its server like a deploy, and refuses it when it has no transfer runner.

const ids = testIds();
const spec = makeDeploymentSpec({
  config: makeEffectiveConfig(makeContext({ ids })),
  instanceId: ids.instanceId,
  deploymentId: Bun.randomUUIDv7(),
  revision: 1,
  project: { id: ids.projectId, slug: "shop" },
  environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
  resource: { id: ids.resourceId, slug: "web" },
  artifact: { imageRef: "traefik/whoami" },
});
const backup: BackupTransfer = {
  from: { kind: "source", subject: { spec, target: { kind: "volume", volume: "data" } } },
  to: { kind: "object", object: { destination: { kind: "local", path: "/srv/backups" }, key: "a.tar" } },
};
const body: StartOperationBody = { kind: "backup", idempotencyKey: "run:backup", backup };
const ctx = { signal: new AbortController().signal, emit: () => undefined };
const base = { runtime: createFakeRuntime(), builders: new Map(), fetcherFor: () => ({}) as never, stateDir: "/tmp" };

describe("backup operations", () => {
  test("run the transfer with the agent's server label on the subject", async () => {
    const seen: BackupTransfer[] = [];
    const run = createOperationRunner({
      ...base,
      serverId: "server-1",
      transferBackup: async transfer => {
        seen.push(transfer);
        return { sizeBytes: 42 };
      },
    });
    expect(await run(body, ctx)).toEqual({ sizeBytes: 42 });
    const from = seen[0]?.from;
    expect(from?.kind === "source" && from.subject.spec.services[0]?.labels[LABELS.server]).toBe("server-1");
    expect(seen[0]?.to).toEqual(backup.to);
  });

  test("are refused by an agent without backups", async () => {
    await expect(createOperationRunner(base)(body, ctx)).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });
});
