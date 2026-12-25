import { describe, expect, test } from "bun:test";
import { AcornError, type NormalizedGitEvent, type RepositoryLink } from "@neotamia/ntacorn-contracts";
import { createFakeGitProvider, createFakeStatusReporter, signWebhookBody } from "@/index";

const SHA = "d".repeat(40);
const link: RepositoryLink = {
  id: "0194f5a0-0000-7000-8000-000000000001",
  resourceId: "0194f5a0-0000-7000-8000-000000000002",
  installationId: 77,
  owner: "neotamia",
  repo: "sample-app",
  repoId: 4242,
  defaultBranch: "main",
  createdAt: new Date(),
  updatedAt: new Date(),
};
const push: NormalizedGitEvent = {
  type: "push",
  provider: "github",
  deliveryId: "d-1",
  installationId: 77,
  repository: { repoId: 4242, owner: "neotamia", repo: "sample-app" },
  ref: "refs/heads/main",
  branch: "main",
  headSha: SHA,
  deleted: false,
};

describe("createFakeGitProvider", () => {
  test("verifyWebhook hands back signed events and refuses a bad signature", async () => {
    const provider = createFakeGitProvider();
    expect(await provider.verifyWebhook(provider.request([push]))).toEqual({ ok: true, value: [push] });
    const forged = await provider.verifyWebhook(provider.request([push], { signature: "sha256=00" }));
    expect(forged.ok ? [] : forged.error.map(entry => entry.code)).toEqual(["WEBHOOK_SIGNATURE_INVALID"]);
    const body = new TextEncoder().encode('[{"type":"ping"}]');
    const invalid = await provider.verifyWebhook({
      headers: new Headers({ "x-hub-signature-256": signWebhookBody(provider.secret, body) }),
      body,
    });
    expect(invalid.ok).toBe(false);
  });

  test("CI states, files and lost access", async () => {
    const provider = createFakeGitProvider();
    expect(await provider.combinedCiState(link, SHA)).toBe("success");
    provider.ciStates.set(SHA, "pending");
    expect(await provider.combinedCiState(link, SHA)).toBe("pending");
    provider.setFile(link.repoId, SHA, "paas.yaml", "version: 1\n");
    expect(await provider.readFile(link, SHA, "/paas.yaml")).toBe("version: 1\n");
    expect(await provider.readFile(link, SHA, "missing")).toBeNull();
    const credential = await provider.cloneCredential(link);
    expect(credential.username).toBe("x-access-token");
    expect(credential.expiresAt.getTime()).toBeGreaterThan(Date.now());
    provider.inaccessible.add(link.repoId);
    const error = await provider.cloneCredential(link).catch((caught: unknown) => caught);
    expect((error as AcornError).code).toBe("REPOSITORY_NOT_ACCESSIBLE");
    expect(provider.credentialsIssued).toHaveLength(1);
  });
});

describe("createFakeStatusReporter", () => {
  test("records the states of each deployment and can fail every call", async () => {
    const reporter = createFakeStatusReporter();
    // The fake reads the id only; a full DeploymentRecord would add nothing here.
    const deployment = { id: "0194f5a0-0000-7000-8000-000000000003" } as Parameters<
      typeof reporter.started
    >[0]["deployment"];
    await reporter.started({ deployment, environmentName: "production", transient: false });
    await reporter.updated({ deploymentId: deployment.id, state: "in_progress" });
    await reporter.updated({
      deploymentId: deployment.id,
      state: "success",
      environmentUrl: "https://api.example.com",
    });
    expect(reporter.states(deployment.id)).toEqual(["started", "in_progress", "success"]);
    expect(reporter.updates.at(-1)?.environmentUrl).toBe("https://api.example.com");
    reporter.failWith = new Error("GitHub is down");
    await expect(reporter.updated({ deploymentId: deployment.id, state: "inactive" })).rejects.toThrow(
      "GitHub is down"
    );
    expect(reporter.states(deployment.id).at(-1)).toBe("inactive");
  });
});
