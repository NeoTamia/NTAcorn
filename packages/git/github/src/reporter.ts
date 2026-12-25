import type {
  DeploymentRecord,
  DeploymentStatusReporter,
  ExternalDeploymentStore,
  ReportedDeploymentState,
} from "@neotamia/ntacorn-contracts";
import { AcornError } from "@neotamia/ntacorn-contracts";
import type { GitHubClient } from "./client";
import { repositoryPath } from "./provider";

// GitHub Deployments API (NTA-19, https://docs.github.com/rest/deployments): `started` creates the
// deployment of the commit, `updated` adds its statuses. A bus subscriber of lot Q calls it and
// isolates its errors, so a GitHub failure never fails an NTAcorn deployment.

export interface GitHubStatusReporterOptions {
  client: GitHubClient;
  store: ExternalDeploymentStore;
}

/** Status descriptions (140 characters at most on GitHub). */
const DESCRIPTIONS: Record<ReportedDeploymentState, string> = {
  in_progress: "NTAcorn is deploying",
  success: "Deployed by NTAcorn",
  failure: "The NTAcorn deployment failed",
  error: "The NTAcorn deployment could not run",
  inactive: "Replaced or removed",
};

/** The ref GitHub deploys: the exact commit when known, else the branch or tag. */
function deploymentRef(deployment: DeploymentRecord): string | undefined {
  const source = deployment.sourceRef;
  if (source.kind !== "git") return undefined;
  return source.commitSha ?? source.ref;
}

/** An absolute http(s) URL, or nothing: GitHub refuses anything else with a 422. */
function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** GitHub Deployments API (NTA-19): `started` creates the deployment, `updated` adds its statuses. */
export function createGitHubStatusReporter(options: GitHubStatusReporterOptions): DeploymentStatusReporter {
  const { client, store } = options;

  return {
    async started({ deployment, environmentName, transient }) {
      const link = await store.linkForDeployment(deployment.id);
      if (!link) return;
      // A redelivered bus event: the GitHub deployment exists already.
      if (await store.find(deployment.id, "github")) return;
      const ref = deploymentRef(deployment);
      if (!ref) return;
      const { data } = await client.request<{ id?: unknown }>({
        method: "POST",
        path: `${repositoryPath(link)}/deployments`,
        auth: { kind: "installation", installationId: link.installationId },
        body: {
          ref,
          task: "deploy",
          environment: environmentName,
          transient_environment: transient,
          // NTAcorn deploys what it was asked to: no merge of the default branch, no wait on contexts
          // (the CI gate already ran, M3-H).
          auto_merge: false,
          required_contexts: [],
          description: `NTAcorn revision ${deployment.revision}`,
          payload: { deploymentId: deployment.id, resourceId: deployment.resourceId, revision: deployment.revision },
        },
      });
      if (typeof data?.id !== "number")
        throw new AcornError("INTERNAL_ERROR", "GitHub answered a deployment without id", { status: 201 });
      await store.save({
        deploymentId: deployment.id,
        provider: "github",
        externalId: String(data.id),
        environmentName,
        lastState: "pending",
      });
    },

    async updated({ deploymentId, state, environmentUrl, logUrl }) {
      const external = await store.find(deploymentId, "github");
      if (!external || external.lastState === state) return;
      const link = await store.linkForDeployment(deploymentId);
      if (!link) return;
      const environment = httpUrl(environmentUrl);
      const log = httpUrl(logUrl);
      await client.request({
        method: "POST",
        path: `${repositoryPath(link)}/deployments/${encodeURIComponent(external.externalId)}/statuses`,
        auth: { kind: "installation", installationId: link.installationId },
        body: {
          state,
          description: DESCRIPTIONS[state],
          ...(environment ? { environment_url: environment } : {}),
          ...(log ? { log_url: log } : {}),
        },
      });
      await store.save({
        deploymentId,
        provider: "github",
        externalId: external.externalId,
        environmentName: external.environmentName,
        lastState: state,
      });
    },
  };
}
