import { unwrap } from "@neotamia/ntacorn-api-client";
import {
  shortRefName,
  type Deployment,
  type DeploymentSourceRef,
  type DeploymentStatus,
} from "@neotamia/ntacorn-contracts";
import { booleanOption, integerOption, stringOption } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderJson, renderTable } from "../output";
import { requireDeploymentId, resolveEnvironment, resolveResource } from "../scope";

const POLL_INTERVAL_MS = 1000;
const DEFAULT_TIMEOUT_SECONDS = 900;

/** `active` ends a wait; superseded and stopped can only follow it, so they count as success too. */
const SUCCESS: ReadonlySet<DeploymentStatus> = new Set(["active", "superseded", "stopped"]);
const FAILURE: ReadonlySet<DeploymentStatus> = new Set(["failed", "cancelled"]);

const waitOptions = { wait: { type: "boolean" }, timeout: { type: "string" } } as const;

/** `v1.0.0@0123456`: the branch or tag a Git deployment came from, then its commit (NTA-92). */
export function describeSource(source: DeploymentSourceRef): string {
  if (source.kind === "image") return source.image;
  const pullRequest = source.ref && /^refs\/pull\/([0-9]+)\/head$/.exec(source.ref);
  const ref = source.ref && (pullRequest ? `pr-${pullRequest[1]}` : (shortRefName(source.ref)?.name ?? source.ref));
  const commit = source.commitSha?.slice(0, 7);
  return [ref, commit].filter(Boolean).join("@") || "-";
}

function describeDeployment(deployment: Pick<Deployment, "revision" | "status" | "id">): string {
  return `revision ${deployment.revision} (${deployment.id}) is ${deployment.status}`;
}

/** Polls the deployment until it is active or ended. Returns the exit code. */
async function waitAndReport(context: Context, initial: Deployment): Promise<number> {
  const { io } = context;
  const timeout = integerOption(context.args.values, "timeout", 1, 86_400) ?? DEFAULT_TIMEOUT_SECONDS;
  const deadline = io.now() + timeout * 1000;
  const client = await context.client();
  let deployment = initial;
  if (!context.json) io.stdout(`Waiting: ${describeDeployment(deployment)}\n`);
  while (!SUCCESS.has(deployment.status) && !FAILURE.has(deployment.status)) {
    if (io.now() >= deadline)
      throw new CliError(`Timed out after ${timeout}s: ${describeDeployment(deployment)}. It keeps running.`);
    // Each poll depends on the previous answer: sequential on purpose.
    // oxlint-disable-next-line no-await-in-loop
    await io.sleep(POLL_INTERVAL_MS);
    const previous = deployment.status;
    // oxlint-disable-next-line no-await-in-loop
    deployment = await unwrap(client.api.v1.deployments({ deploymentId: deployment.id }).get());
    if (!context.json && deployment.status !== previous) io.stdout(`  ${deployment.status}\n`);
  }
  if (context.json) io.stdout(renderJson(deployment));
  if (SUCCESS.has(deployment.status)) {
    if (!context.json) io.stdout(`Deployed revision ${deployment.revision}.\n`);
    return 0;
  }
  if (!context.json) {
    const reason = deployment.error ? `: ${deployment.error.message} (${deployment.error.code})` : "";
    io.stderr(`acorn: revision ${deployment.revision} ${deployment.status}${reason}\n`);
  }
  return 1;
}

async function report(context: Context, deployment: Deployment): Promise<number> {
  if (booleanOption(context.args.values, "wait")) return waitAndReport(context, deployment);
  emit(
    context,
    deployment,
    () => `Queued ${describeDeployment(deployment)}.\nFollow it with \`acorn logs ${deployment.id} --follow\`.\n`
  );
  return 0;
}

export const deploy: Command = {
  name: "deploy",
  usage: "acorn deploy <resource> [--wait] [--timeout <seconds>] [--ref <git-ref>]",
  summary: "Queue a deployment of the resource, and with --wait follow it until it is active",
  options: { ...waitOptions, ref: { type: "string" } },
  async run(context) {
    const [resourceRef, ...extra] = context.args.positionals;
    if (!resourceRef) throw usageError("Missing <resource>.");
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    const ref = stringOption(context.args.values, "ref");
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const deployment = await unwrap(
      client.api.v1
        .resources({ resourceId: resource.id })
        .deployments.post({ trigger: "cli", ...(ref === undefined ? {} : { ref }) })
    );
    return report(context, deployment);
  },
};

export const rollback: Command = {
  name: "rollback",
  usage: "acorn rollback <deployment> [--wait] [--timeout <seconds>]",
  summary: "Queue a new revision that reuses the artifact and configuration of <deployment>",
  options: waitOptions,
  async run(context) {
    const deploymentId = requireDeploymentId(context.args.positionals[0]);
    const client = await context.client();
    const deployment = await unwrap(client.api.v1.deployments({ deploymentId }).rollback.post());
    return report(context, deployment);
  },
};

export const status: Command = {
  name: "status",
  usage: "acorn status [<resource>]",
  summary: "Show the resources of the environment, or the recent deployments of one resource",
  async run(context) {
    const [resourceRef] = context.args.positionals;
    const client = await context.client();
    if (!resourceRef) {
      const { project, environment } = await resolveEnvironment(context);
      const { items } = await unwrap(client.api.v1.environments({ environmentId: environment.id }).resources.get());
      emit(
        context,
        { project, environment, resources: items },
        () =>
          `Project ${project.slug}, environment ${environment.slug}\n\n` +
          renderTable(
            ["RESOURCE", "TYPE", "STATUS", "REVISION", "ID"],
            items.map(item => [item.slug, item.type, item.status, String(item.lastRevision), item.id]),
            "No resource. Run `acorn resource create <slug> --image <ref>`."
          )
      );
      return;
    }
    const resource = await resolveResource(context, resourceRef);
    const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id }).deployments.get());
    const recent = items.toSorted((a, b) => b.revision - a.revision).slice(0, 10);
    emit(
      context,
      { resource, deployments: items },
      () =>
        `Resource ${resource.slug} (${resource.type}) is ${resource.status}\n\n` +
        renderTable(
          ["REVISION", "STATUS", "TRIGGER", "SOURCE", "QUEUED", "ID"],
          recent.map(item => [
            String(item.revision),
            item.status,
            item.trigger,
            describeSource(item.sourceRef),
            formatDate(item.queuedAt),
            item.id,
          ]),
          "No deployment yet."
        )
    );
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  isRecord(value) && Symbol.asyncIterator in value;

/** One SSE message (`{ event, data }` from Eden) or a raw chunk, as the text to print. */
function logText(chunk: unknown): { text: string; json: unknown } | undefined {
  const data = isRecord(chunk) && "data" in chunk ? chunk.data : chunk;
  if (data === undefined || data === null || data === "") return undefined;
  if (isRecord(data) && typeof data.line === "string") return { text: data.line, json: data };
  if (typeof data === "string") return { text: data, json: { line: data } };
  return { text: JSON.stringify(data), json: data };
}

/**
 * The revision a `--revision` names: a number, `N` for the latest, `N-<k>` for the k-th before it
 * (M5-E: the file logs of the last revisions stay readable).
 */
export function pickRevision(
  deployments: Pick<Deployment, "id" | "revision">[],
  spec: string
): Pick<Deployment, "id" | "revision"> {
  const match = /^(?:(\d+)|N(?:-(\d+))?)$/.exec(spec.trim());
  if (!match) throw usageError("--revision must be a number, N or N-<k> (N-3 is three revisions before the latest).");
  const latest = Math.max(0, ...deployments.map(deployment => deployment.revision));
  const revision = match[1] === undefined ? latest - Number(match[2] ?? 0) : Number(match[1]);
  const found = deployments.find(deployment => deployment.revision === revision);
  if (!found) throw new CliError(`Revision ${spec} (${revision}) not found: the latest is ${latest}.`);
  return found;
}

export const logs: Command = {
  name: "logs",
  usage:
    "acorn logs <deployment> | <resource> --revision <n|N|N-k> | --deployment <id> [--follow] [--stream build|runtime] [--tail <lines>]",
  summary:
    "Print the build or runtime logs of a deployment or of a past revision (--json prints one JSON object per line)",
  options: {
    follow: { type: "boolean", short: "f" },
    stream: { type: "string" },
    revision: { type: "string" },
    deployment: { type: "string" },
    tail: { type: "string" },
  },
  async run(context) {
    const [ref] = context.args.positionals;
    const revision = stringOption(context.args.values, "revision");
    const explicit = stringOption(context.args.values, "deployment");
    if (revision !== undefined && explicit !== undefined)
      throw usageError("--revision and --deployment exclude each other.");
    let deploymentId: string;
    if (explicit !== undefined) deploymentId = requireDeploymentId(explicit);
    else if (revision !== undefined) {
      if (!ref) throw usageError("--revision needs the <resource> it belongs to.");
      const resource = await resolveResource(context, ref);
      const client = await context.client();
      const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id }).deployments.get());
      deploymentId = pickRevision(items, revision).id;
    } else deploymentId = requireDeploymentId(ref);
    const stream = stringOption(context.args.values, "stream");
    if (stream !== undefined && stream !== "build" && stream !== "runtime")
      throw usageError("--stream must be build or runtime.");
    const follow = booleanOption(context.args.values, "follow");
    const tail = integerOption(context.args.values, "tail", 1, 10_000);
    const client = await context.client();
    const { data, error } = await client.api.v1.deployments({ deploymentId }).logs.get({
      query: {
        ...(stream === undefined ? {} : { stream }),
        ...(follow ? { follow: true } : {}),
        ...(tail === undefined ? {} : { tail }),
      },
    });
    if (error) throw error;
    const print = (chunk: unknown) => {
      const entry = logText(chunk);
      if (!entry) return;
      context.io.stdout(context.json ? `${JSON.stringify(entry.json)}\n` : `${entry.text.replace(/\n$/, "")}\n`);
    };
    // Eden yields the messages of a text/event-stream response; any other body arrives whole.
    // Typed as unknown on purpose: the route type only describes the stream, the plain body is a fallback.
    const body: unknown = data;
    if (isAsyncIterable(body)) for await (const chunk of body) print(chunk);
    else if (typeof body === "string") for (const line of body.split("\n")) print(line);
    else print(body);
  },
};
