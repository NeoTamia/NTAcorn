import { describe, expect, test } from "bun:test";
import { AcornError, type DeploymentSpec, type SeedPolicy } from "@neotamia/ntacorn-contracts";
import { createPreviewSeeder, type SeedClaim } from "@/seed";

const POLICY: SeedPolicy = {
  projectId: "p",
  resourceSlug: "db",
  source: { kind: "prod-snapshot" },
  enabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const specOf = (slug: string, kind: "preview" | "permanent" = "preview") =>
  ({
    project: { id: "p", slug: "shop" },
    environment: { id: "e", slug: "pr-1", kind },
    resource: { id: `r-${slug}`, slug, type: "application" },
  }) as DeploymentSpec;

const ctx = () => ({ signal: new AbortController().signal, log: { write: () => undefined } });

function harness(policy: SeedPolicy | null = POLICY) {
  const claims: SeedClaim[] = [];
  const released: string[] = [];
  const restored: string[] = [];
  let state: "free" | "seeding" | "seeded" = "free";
  let fail = false;
  const seeder = createPreviewSeeder({
    policyFor: async () => policy,
    async claim() {
      const answer: SeedClaim = state === "free" ? "claimed" : state;
      if (answer === "claimed") state = "seeding";
      claims.push(answer);
      return answer;
    },
    async release(_environmentId, outcome) {
      released.push(outcome);
      state = outcome === "seeded" ? "seeded" : "free";
    },
    async restore({ spec }) {
      restored.push(spec.resource.slug);
      if (fail) throw new Error("raw tool output");
    },
    pollMs: 5,
    timeoutMs: 200,
  });
  return {
    seeder,
    claims,
    released,
    restored,
    set: (value: typeof state) => (state = value),
    failNext: () => (fail = true),
  };
}

describe("preview seeder (M5-K)", () => {
  test("seeds once per preview, before the first application, never for the database itself", async () => {
    const h = harness();
    expect(await h.seeder.ensureSeeded({ deploymentId: "d0", spec: specOf("db") }, ctx())).toBe("skipped");
    expect(await h.seeder.ensureSeeded({ deploymentId: "d1", spec: specOf("web") }, ctx())).toBe("seeded");
    expect(await h.seeder.ensureSeeded({ deploymentId: "d2", spec: specOf("worker") }, ctx())).toBe("skipped");
    expect(h.restored).toEqual(["web"]);
    expect(h.released).toEqual(["seeded"]);
  });

  test("skipped outside previews and without an enabled policy", async () => {
    expect(await harness().seeder.ensureSeeded({ deploymentId: "d", spec: specOf("web", "permanent") }, ctx())).toBe(
      "skipped"
    );
    expect(await harness(null).seeder.ensureSeeded({ deploymentId: "d", spec: specOf("web") }, ctx())).toBe("skipped");
    const disabled = harness({ ...POLICY, enabled: false });
    expect(await disabled.seeder.ensureSeeded({ deploymentId: "d", spec: specOf("web") }, ctx())).toBe("skipped");
    expect(disabled.claims).toEqual([]);
  });

  test("waits while another deployment seeds, then skips once it is seeded", async () => {
    const h = harness();
    h.set("seeding");
    setTimeout(() => h.set("seeded"), 20);
    expect(await h.seeder.ensureSeeded({ deploymentId: "d", spec: specOf("web") }, ctx())).toBe("skipped");
    expect(h.claims.at(0)).toBe("seeding");
    expect(h.restored).toEqual([]);
  });

  test("a failure releases the claim and hides raw errors behind RESTORE_FAILED", async () => {
    const h = harness();
    h.failNext();
    const failure = await h.seeder.ensureSeeded({ deploymentId: "d", spec: specOf("web") }, ctx()).catch(e => e);
    expect(failure).toBeInstanceOf(AcornError);
    expect(failure).toMatchObject({ code: "RESTORE_FAILED", message: "The preview database could not be seeded" });
    expect(h.released).toEqual(["failed"]);
  });

  test("gives up with RESTORE_FAILED when another seed never ends", async () => {
    const h = harness();
    h.set("seeding");
    await expect(h.seeder.ensureSeeded({ deploymentId: "d", spec: specOf("web") }, ctx())).rejects.toMatchObject({
      code: "RESTORE_FAILED",
    });
  });
});
