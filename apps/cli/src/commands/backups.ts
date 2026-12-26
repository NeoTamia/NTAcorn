import { unwrap } from "@neotamia/ntacorn-api-client";
import type { BackupPolicy, BackupRun, RestoreBackup } from "@neotamia/ntacorn-contracts";
import { booleanOption, positionalArguments, stringOption } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { isUuid, resolveResource } from "../scope";

// Backups of a resource (lot AD, M5-I): run a policy now, list the runs, restore one. Destinations
// and policies are managed by `acorn backup destination|policy` (backup-settings.ts, NTA-104).

const POLL_INTERVAL_MS = 1000;
const POLL_LIMIT = 3600;

/** `12.3 MB`, base 1000 like Docker. */
export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return "-";
  const units = ["B", "kB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

const formatDuration = (ms: number | undefined) => (ms === undefined ? "-" : `${(ms / 1000).toFixed(1)}s`);

const describePolicy = (policy: BackupPolicy) =>
  `${policy.source.kind === "volume" ? `volume ${policy.source.volume}` : `postgres ${policy.source.database ?? "postgres"}`}`;

async function policiesOf(context: Context, resourceRef: string) {
  const resource = await resolveResource(context, resourceRef);
  const client = await context.client();
  const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id })["backup-policies"].get());
  return { resource, policies: items };
}

/** The policy named by --policy, else the resource's only one. */
function choosePolicy(policies: BackupPolicy[], slug: string, policyId: string | undefined): BackupPolicy {
  if (policyId) {
    const policy = policies.find(entry => entry.id === policyId);
    if (!policy) throw new CliError(`No backup policy ${policyId} on ${slug}.`);
    return policy;
  }
  if (policies.length === 0)
    throw new CliError(`${slug} has no backup policy. Add one with \`acorn backup policy add ${slug}\`.`);
  if (policies.length > 1)
    throw usageError(`${slug} has ${policies.length} backup policies: pass --policy <id> (see \`acorn backup list\`).`);
  return policies[0] as BackupPolicy;
}

function runRow(run: BackupRun, policy?: BackupPolicy): string[] {
  return [
    run.id,
    policy ? describePolicy(policy) : run.policyId,
    run.status,
    run.trigger,
    formatSize(run.sizeBytes),
    formatDuration(run.durationMs),
    formatDate(run.createdAt),
    run.error?.code ?? "",
  ];
}

export const backupRun: Command = {
  name: "backup run",
  usage: "acorn backup run <resource> [--policy <id>] [--wait]",
  summary: "Back up a resource now with its policy, and with --wait follow the run until it ends",
  options: { policy: { type: "string" }, wait: { type: "boolean" } },
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const { resource, policies } = await policiesOf(context, resourceRef);
    const policy = choosePolicy(policies, resource.slug, stringOption(context.args.values, "policy"));
    const client = await context.client();
    let run = await unwrap(client.api.v1["backup-policies"]({ policyId: policy.id }).run.post());
    if (booleanOption(context.args.values, "wait"))
      for (let poll = 0; (run.status === "queued" || run.status === "running") && poll < POLL_LIMIT; poll += 1) {
        // oxlint-disable-next-line no-await-in-loop -- each poll waits for the previous answer
        await context.io.sleep(POLL_INTERVAL_MS);
        // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
        run = await unwrap(client.api.v1["backup-runs"]({ runId: run.id }).get());
      }
    emit(context, run, () =>
      run.status === "succeeded"
        ? `Backed up ${resource.slug} (${describePolicy(policy)}): ${formatSize(run.sizeBytes)} in ${formatDuration(run.durationMs)}, run ${run.id}.\n`
        : run.status === "failed"
          ? `The backup of ${resource.slug} failed (${run.error?.code ?? "unknown"}): ${run.error?.message ?? ""}\n`
          : `Started a backup of ${resource.slug} (${describePolicy(policy)}), run ${run.id}. Follow it with \`acorn backup list ${resource.slug}\`.\n`
    );
    return run.status === "failed" ? 1 : 0;
  },
};

export const backupList: Command = {
  name: "backup list",
  usage: "acorn backup list <resource> [--policy <id>]",
  summary: "List the backup policies of a resource and their runs, most recent first",
  options: { policy: { type: "string" } },
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const { resource, policies } = await policiesOf(context, resourceRef);
    const policyId = stringOption(context.args.values, "policy");
    const chosen = policyId ? [choosePolicy(policies, resource.slug, policyId)] : policies;
    const client = await context.client();
    const runs = (
      await Promise.all(
        chosen.map(async policy => {
          const { items } = await unwrap(client.api.v1["backup-policies"]({ policyId: policy.id }).runs.get());
          return items.map(run => ({ run, policy }));
        })
      )
    )
      .flat()
      .toSorted((a, b) => new Date(b.run.createdAt).getTime() - new Date(a.run.createdAt).getTime());
    emit(context, { policies: chosen, runs: runs.map(entry => entry.run) }, () => {
      const header = renderTable(
        ["POLICY", "SOURCE", "SCHEDULE", "RETENTION", "ENCRYPTED", "NEXT RUN"],
        chosen.map(policy => [
          policy.id,
          describePolicy(policy),
          policy.enabled ? policy.schedule : `${policy.schedule} (disabled)`,
          [
            policy.retention.count === undefined ? "" : `${policy.retention.count} runs`,
            policy.retention.maxAge === undefined ? "" : `${policy.retention.maxAge}`,
          ]
            .filter(Boolean)
            .join(", "),
          policy.encrypt ? "yes" : "no",
          formatDate(policy.nextRunAt),
        ]),
        `${resource.slug} has no backup policy.`
      );
      if (chosen.length === 0) return header;
      const table = renderTable(
        ["RUN", "SOURCE", "STATUS", "TRIGGER", "SIZE", "DURATION", "CREATED", "ERROR"],
        runs.map(entry => runRow(entry.run, entry.policy)),
        `No backup yet. Start one with \`acorn backup run ${resource.slug}\`.`
      );
      return `${header}\n${table}`;
    });
  },
};

export const backupRestore: Command = {
  name: "backup restore",
  usage: "acorn backup restore <run id> [--into <resource>] [--volume <key>]",
  summary: "Restore a backup into its resource, another one (--into) or a new volume (--volume)",
  options: { into: { type: "string" }, volume: { type: "string" } },
  async run(context) {
    const [runId] = positionalArguments(context.args.positionals, ["run id"]);
    if (!isUuid(runId)) throw usageError(`"${runId}" is not a run id: pass one from \`acorn backup list\`.`);
    const into = stringOption(context.args.values, "into");
    const volume = stringOption(context.args.values, "volume");
    const target = into ? await resolveResource(context, into) : undefined;
    const body: RestoreBackup = { ...(target ? { resourceId: target.id } : {}), ...(volume ? { volume } : {}) };
    const client = await context.client();
    const run = await unwrap(client.api.v1["backup-runs"]({ runId }).get());
    const accepted = await unwrap(client.api.v1["backup-runs"]({ runId }).restore.post(body));
    emit(context, { runId, ...body, accepted }, () =>
      renderFields([
        ["Restoring", run.key ?? run.id],
        ["Into", `${target?.slug ?? run.resourceId}${volume ? `, volume ${volume}` : ""}`],
        ["Status", "accepted: the restore runs on the resource's server"],
      ])
    );
  },
};
