import {
  AcornError,
  type BackupContext,
  type DeploymentSpec,
  type PreviewSeeder,
  type SeedPolicy,
} from "@neotamia/ntacorn-contracts";

// Preview database seed (M5-K, NTA-32), the `db-seed` of spec M5 3.1: the `seed` step of the
// pipeline restores the seed policy's source into the preview's database before its applications
// are first applied. `s3` restores a backup run from its destination; `prod-snapshot` streams a
// pg_dump of the template environment's database straight into pg_restore. Both run on the node
// through the agent (`restore`, given by the control plane); this module decides when.

export type SeedClaim = "claimed" | "seeding" | "seeded";

export interface PreviewSeederDependencies {
  /** The seed policy of the preview's project, null without one. */
  policyFor(projectId: string): Promise<SeedPolicy | null>;
  /**
   * Takes the seed of a preview environment: `claimed` for the caller, `seeding` while another
   * deployment seeds it, `seeded` once done. A failed seed can be claimed again.
   */
  claim(environmentId: string): Promise<SeedClaim>;
  /** Records the outcome of a claimed seed. */
  release(environmentId: string, outcome: "seeded" | "failed"): Promise<void>;
  /** Restores the policy's source into the preview's database. Throws RESTORE_FAILED. */
  restore(input: { policy: SeedPolicy; spec: DeploymentSpec }, ctx: BackupContext): Promise<void>;
  /** Wait between two looks at a seed another deployment runs. Default 2 s. */
  pollMs?: number | undefined;
  /** How long a deployment waits for another's seed. Default 15 min. */
  timeoutMs?: number | undefined;
}

const DEFAULT_POLL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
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

/**
 * The seeder of the pipeline: `skipped` outside previews, without an enabled policy, for the
 * database itself (it must start before it can be seeded) and once its environment is seeded.
 */
export function createPreviewSeeder(dependencies: PreviewSeederDependencies): PreviewSeeder {
  const pollMs = dependencies.pollMs ?? DEFAULT_POLL_MS;
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async ensureSeeded({ spec }, ctx) {
      if (spec.environment.kind !== "preview") return "skipped";
      const policy = await dependencies.policyFor(spec.project.id);
      if (!policy?.enabled || spec.resource.slug === policy.resourceSlug) return "skipped";
      const environmentId = spec.environment.id;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- waits for another deployment's seed
        const claim = await dependencies.claim(environmentId);
        if (claim === "seeded") return "skipped";
        if (claim === "claimed") break;
        if (Date.now() >= deadline)
          throw new AcornError("RESTORE_FAILED", "The preview database is still being seeded by another deployment");
        // oxlint-disable-next-line no-await-in-loop -- one look every pollMs
        await sleep(pollMs, ctx.signal);
      }
      ctx.log.write(`Seeding the preview database ${policy.resourceSlug} (${policy.source.kind})`);
      try {
        await dependencies.restore({ policy, spec }, ctx);
      } catch (error) {
        await dependencies.release(environmentId, "failed").catch(() => undefined);
        if (error instanceof AcornError) throw error;
        throw new AcornError("RESTORE_FAILED", "The preview database could not be seeded");
      }
      await dependencies.release(environmentId, "seeded");
      ctx.log.write("The preview database is seeded");
      return "seeded";
    },
  };
}
