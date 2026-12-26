import { unwrap } from "@neotamia/ntacorn-api-client";
import type { Environment, Preview, PreviewPolicy, PutPreviewPolicy } from "@neotamia/ntacorn-contracts";
import { readFile, stat } from "node:fs/promises";
import { booleanOption, integerOption, positionalArguments, stringOption, type OptionValues } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { resolveProject } from "../scope";

// Preview environments of pull requests (NTA-15, M3-F). The basic auth password is read from a file,
// never from an argument (shell history, `ps`), and the API stores it encrypted without returning it.

const POLICY_OPTIONS = {
  enable: { type: "boolean" },
  disable: { type: "boolean" },
  template: { type: "string" },
  ttl: { type: "string" },
  "basic-auth": { type: "string" },
  "no-basic-auth": { type: "boolean" },
  "require-ci": { type: "boolean" },
  "ignore-ci": { type: "boolean" },
  max: { type: "string" },
} as const;

/** A Duration of the contracts (`90m`, `72h`), or whole days (`7d`), which the API takes in hours. */
export function parseTtl(text: string): string {
  const days = /^([1-9][0-9]{0,4})d$/.exec(text);
  if (days) return `${Number(days[1]) * 24}h`;
  if (/^[1-9][0-9]*(ms|s|m|h)$/.test(text)) return text;
  throw usageError(`--ttl expects a duration such as 7d, 72h or 90m, got "${text}".`);
}

/** `<user>` keeps the stored password; `<user>:<password file>` sets a new one. */
async function readBasicAuth(
  context: Context,
  text: string,
  current: PreviewPolicy["basicAuth"]
): Promise<NonNullable<PutPreviewPolicy["basicAuth"]>> {
  const separator = text.indexOf(":");
  const user = separator < 0 ? text : text.slice(0, separator);
  const file = separator < 0 ? undefined : text.slice(separator + 1);
  if (!/^[^:\s]{1,100}$/.test(user))
    throw usageError("--basic-auth expects <user>:<password file>, the user without spaces.");
  if (file === undefined) {
    if (current?.user === user) return { user };
    throw usageError(`--basic-auth ${user} needs a password file: --basic-auth ${user}:<password file>.`);
  }
  if (!file) throw usageError("--basic-auth expects <user>:<password file>.");
  let password: string;
  try {
    password = await readFile(file, "utf8");
    // Like ~/.acorn/config: say so when other users can read the password.
    if (((await stat(file)).mode & 0o077) !== 0)
      context.io.stderr(`acorn: ${file} is readable by other users; run \`chmod 600 ${file}\`.\n`);
  } catch {
    throw new CliError(`Cannot read the password file ${file}.`);
  }
  // Editors end files with a newline; it is not part of the password.
  password = password.replace(/\r?\n$/, "");
  if (password.length < 8 || password.length > 256)
    throw new CliError("The basic auth password must hold 8 to 256 characters.");
  if (/[\r\n]/.test(password)) throw new CliError("The basic auth password must fit on one line.");
  return { user, password };
}

const hasChanges = (values: OptionValues) =>
  Object.keys(POLICY_OPTIONS).some(name => values[name] !== undefined && values[name] !== false);

/** PUT replaces the whole policy: the fields not given keep their current value. */
async function mergePolicy(
  context: Context,
  current: PreviewPolicy,
  environments: () => Promise<Environment[]>,
  project: { id: string; slug: string }
): Promise<PutPreviewPolicy> {
  const values = context.args.values;
  const pair = (on: string, off: string) => {
    if (booleanOption(values, on) && booleanOption(values, off))
      throw usageError(`Pass --${on} or --${off}, not both.`);
    return booleanOption(values, on) ? true : booleanOption(values, off) ? false : undefined;
  };
  const enabled = pair("enable", "disable") ?? current.enabled;
  const requireCiPass = pair("require-ci", "ignore-ci") ?? current.requireCiPass;
  const ttlOption = stringOption(values, "ttl");
  const maxConcurrent = integerOption(values, "max", 1, 100) ?? current.maxConcurrent;
  const templateRef = stringOption(values, "template");
  const basicAuthOption = stringOption(values, "basic-auth");
  if (basicAuthOption !== undefined && booleanOption(values, "no-basic-auth"))
    throw usageError("Pass --basic-auth or --no-basic-auth, not both.");

  let templateEnvironmentId = current.templateEnvironmentId;
  if (templateRef !== undefined) {
    const template = (await environments()).find(item => item.slug === templateRef || item.id === templateRef);
    if (!template) throw new CliError(`Environment "${templateRef}" not found in project "${project.slug}".`);
    if (template.kind === "preview")
      throw usageError("A preview environment cannot be the template of other previews.");
    templateEnvironmentId = template.id;
  }
  const basicAuth = booleanOption(values, "no-basic-auth")
    ? null
    : basicAuthOption !== undefined
      ? await readBasicAuth(context, basicAuthOption, current.basicAuth)
      : current.basicAuth
        ? { user: current.basicAuth.user }
        : undefined;
  return {
    enabled,
    ttl: ttlOption === undefined ? current.ttl : parseTtl(ttlOption),
    requireCiPass,
    maxConcurrent,
    ...(templateEnvironmentId === undefined ? {} : { templateEnvironmentId }),
    ...(basicAuth === undefined ? {} : { basicAuth }),
  };
}

export function describePolicy(policy: PreviewPolicy, environments: Environment[]): string {
  const template = environments.find(item => item.id === policy.templateEnvironmentId);
  return renderFields([
    ["Previews", policy.enabled ? "enabled" : "disabled"],
    [
      "Template",
      policy.templateEnvironmentId
        ? (template?.slug ?? policy.templateEnvironmentId)
        : "staging if it exists, else production",
    ],
    ["TTL", `${policy.ttl} without activity`],
    ["CI", policy.requireCiPass ? "required before deploying" : "ignored"],
    ["Basic auth", policy.basicAuth ? `user ${policy.basicAuth.user} (password stored encrypted)` : "none"],
    ["Max concurrent", String(policy.maxConcurrent)],
    ["Updated", formatDate(policy.updatedAt)],
  ]);
}

export const previewPolicy: Command = {
  name: "preview policy",
  usage:
    "acorn preview policy [<project>] [--enable|--disable] [--template <env>] [--ttl <duration>] " +
    "[--basic-auth <user>:<password file> | --no-basic-auth] [--require-ci|--ignore-ci] [--max <n>]",
  summary: "Show or change when pull requests get a preview environment, and how it is protected",
  options: POLICY_OPTIONS,
  async run(context) {
    positionalArguments(context.args.positionals, [], 1);
    const project = await resolveProject(context, context.args.positionals[0]);
    const client = await context.client();
    const level = client.api.v1.projects({ projectId: project.id })["preview-policy"];
    let cached: Environment[] | undefined;
    const environments = async () =>
      (cached ??= (await unwrap(client.api.v1.projects({ projectId: project.id }).environments.get())).items);
    const current = await unwrap(level.get());
    if (!hasChanges(context.args.values)) {
      const list = await environments();
      emit(context, current, () => `Preview policy of ${project.slug}:\n${describePolicy(current, list)}`);
      return;
    }
    const policy = await unwrap(level.put(await mergePolicy(context, current, environments, project)));
    const list = await environments();
    emit(context, policy, () => `Updated the preview policy of ${project.slug}:\n${describePolicy(policy, list)}`);
  },
};

/** `12` or `#12`. */
function pullRequestArgument(text: string): string {
  const number = text.replace(/^#/, "");
  if (!/^[1-9][0-9]{0,15}$/.test(number)) throw usageError(`Expected a pull request number, got "${text}".`);
  return number;
}

const shortSha = (sha: string) => sha.slice(0, 7);

export const previewList: Command = {
  name: "preview list",
  usage: "acorn preview list [--project <project>]",
  summary: "List the previews of a project: pull request, state, URL and expiry",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const project = await resolveProject(context);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).previews.get());
    const previews = items.toSorted((a, b) => a.pullRequest - b.pullRequest);
    emit(context, previews, () =>
      renderTable(
        ["PR", "STATE", "ENVIRONMENT", "URL", "EXPIRES", "HEAD", "FORK"],
        previews.map(preview => [
          `#${preview.pullRequest}`,
          preview.state,
          preview.slug,
          preview.url ?? "-",
          formatDate(preview.expiresAt),
          `${preview.headRef}@${shortSha(preview.headSha)}`,
          preview.fork ? "yes" : "no",
        ]),
        `No preview in ${project.slug}. \`acorn preview policy ${project.slug} --enable\` turns them on.`
      )
    );
  },
};

const NEXT_STEP: Record<Preview["state"], string> = {
  awaiting_approval: "it still waits for an approval",
  waiting_ci: "it deploys once the CI of its head commit passes",
  deploying: "its first deployment is running",
  active: "it is deployed",
  deleting: "it is being destroyed",
};

export const previewApprove: Command = {
  name: "preview approve",
  usage: "acorn preview approve <pr> --sha <commit> [--project <project>]",
  summary: "Let the pull request of a fork deploy the head commit you reviewed (I34, NTA-114)",
  options: { sha: { type: "string" } },
  async run(context) {
    const [pr] = positionalArguments(context.args.positionals, ["pr"]);
    const number = pullRequestArgument(pr);
    // The approval covers one commit: a push after the review needs an approval of its own.
    const sha = context.args.values.sha;
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha))
      throw usageError(
        "--sha expects the full head commit you reviewed (40 hexadecimal characters); " +
          "`acorn preview list --json` shows it as headSha."
      );
    const project = await resolveProject(context);
    const client = await context.client();
    const preview = await unwrap(
      client.api.v1
        .projects({ projectId: project.id })
        .previews({ pr: number })
        .approve.post({ headSha: sha.toLowerCase() })
    );
    emit(
      context,
      preview,
      () =>
        `Approved the preview of PR #${preview.pullRequest} in ${project.slug} ` +
        `(${preview.headRef}@${shortSha(preview.headSha)}): ${NEXT_STEP[preview.state]}.\n`
    );
  },
};

export const previewDestroy: Command = {
  name: "preview destroy",
  usage: "acorn preview destroy <pr> [--project <project>]",
  summary: "Destroy the preview environment of a pull request, its containers, network and volumes",
  async run(context) {
    const [pr] = positionalArguments(context.args.positionals, ["pr"]);
    const number = pullRequestArgument(pr);
    const project = await resolveProject(context);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1.projects({ projectId: project.id }).previews({ pr: number }).delete());
    emit(
      context,
      { projectId: project.id, pullRequest: Number(number), accepted },
      () =>
        `Destroying the preview of PR #${number} in ${project.slug}; the runtime cleans up in the background ` +
        "and its GitHub deployments become inactive.\n"
    );
  },
};
