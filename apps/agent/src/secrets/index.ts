import { SECRETS_TMPFS_ROOT, type DeploymentSecretFiles } from "@neotamia/ntacorn-contracts";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";
import { createSecretFileStore, isTmpfs } from "@neotamia/ntacorn-secrets/tmpfs";
import type { Logger } from "../logger";

// Secrets on the node (M5-A, M5-D): the per-deployment tmpfs the Docker runtime writes the
// delivered secrets to, and the redactor of their values. The values reach the agent in the deploy
// operation (`deploy.secrets`, over mTLS) and are kept in memory, then on the tmpfs only.

export interface AgentSecrets {
  files: DeploymentSecretFiles;
  redactor: typeof createRedactor;
  /** Directory of the per-deployment folders. */
  root: string;
}

/** ACORN_SECRETS_DIR, default SECRETS_TMPFS_ROOT; warns when it is not a tmpfs. */
export async function createAgentSecrets(root: string | undefined, log: Logger): Promise<AgentSecrets> {
  const store = createSecretFileStore({ root: root ?? SECRETS_TMPFS_ROOT });
  if (!(await isTmpfs(store.root))) log("warn", "secrets.not_tmpfs", { reason: "ACORN_SECRETS_DIR is not on a tmpfs" });
  return { files: store, redactor: createRedactor, root: store.root };
}
