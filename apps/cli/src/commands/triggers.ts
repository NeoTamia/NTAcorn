import { unwrap } from "@neotamia/ntacorn-api-client";
import {
  validateTriggerPattern,
  type CreateDeployTrigger,
  type DeployTrigger,
  type TriggerKind,
} from "@neotamia/ntacorn-contracts";
import { booleanOption, positionalArguments, stringOption, type OptionValues } from "../args";
import type { Command } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderTable } from "../output";
import { isUuid, resolveResource } from "../scope";

// Branch and tag triggers of a resource (NTA-21, M3-E). A trigger deploys its resource's own
// environment, so --env only selects where the resource is looked up.

const KIND_OPTIONS = { branch: { type: "string" }, tag: { type: "string" } } as const;

/** Exactly one of --branch and --tag, checked with the API's own glob rules. */
function kindAndPattern(values: OptionValues): { kind: TriggerKind; pattern: string } {
  const branch = stringOption(values, "branch");
  const tag = stringOption(values, "tag");
  if ((branch === undefined) === (tag === undefined)) throw usageError("Pass exactly one of --branch and --tag.");
  const kind: TriggerKind = branch === undefined ? "tag" : "branch";
  const pattern = (branch ?? tag) as string;
  const [problem] = validateTriggerPattern(pattern);
  if (problem) throw usageError(`Invalid ${kind} pattern "${pattern}": ${problem.message}.`);
  return { kind, pattern };
}

const ciLabel = (trigger: DeployTrigger) => (trigger.requireCiPass ? "required" : "ignored");

export const triggerAdd: Command = {
  name: "trigger add",
  usage: "acorn trigger add <resource> (--branch <pattern> | --tag <pattern>) [--ignore-ci] [--disabled]",
  summary: "Deploy a resource when a matching branch or tag is pushed, once its CI passes",
  options: { ...KIND_OPTIONS, "ignore-ci": { type: "boolean" }, disabled: { type: "boolean" } },
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const { kind, pattern } = kindAndPattern(context.args.values);
    const body: CreateDeployTrigger = {
      kind,
      pattern,
      ...(booleanOption(context.args.values, "ignore-ci") ? { requireCiPass: false } : {}),
      ...(booleanOption(context.args.values, "disabled") ? { enabled: false } : {}),
    };
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const trigger = await unwrap(client.api.v1.resources({ resourceId: resource.id }).triggers.post(body));
    emit(
      context,
      trigger,
      () =>
        `Added trigger ${trigger.kind} ${trigger.pattern} on ${resource.slug} (${trigger.id}): ` +
        `${trigger.requireCiPass ? "deploys once the CI of the commit passes" : "deploys without waiting for the CI"}` +
        `${trigger.enabled ? "" : ", disabled for now"}.\n`
    );
  },
};

export const triggerList: Command = {
  name: "trigger list",
  usage: "acorn trigger list <resource>",
  summary: "List the branch and tag triggers of a resource",
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id }).triggers.get());
    emit(context, items, () =>
      renderTable(
        ["KIND", "PATTERN", "CI", "ENABLED", "CREATED", "ID"],
        items.map(trigger => [
          trigger.kind,
          trigger.pattern,
          ciLabel(trigger),
          trigger.enabled ? "yes" : "no",
          formatDate(trigger.createdAt),
          trigger.id,
        ]),
        `No trigger on ${resource.slug}. Add one with \`acorn trigger add ${resource.slug} --branch main\`.`
      )
    );
  },
};

export const triggerRemove: Command = {
  name: "trigger remove",
  usage: "acorn trigger remove (<trigger id> | <resource> (--branch <pattern> | --tag <pattern>))",
  summary: "Remove a trigger, by id or by its resource, kind and pattern",
  options: KIND_OPTIONS,
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["trigger id or resource"]);
    const values = context.args.values;
    const byPattern = stringOption(values, "branch") !== undefined || stringOption(values, "tag") !== undefined;
    const client = await context.client();
    let trigger: DeployTrigger | undefined;
    let triggerId = ref;
    if (byPattern) {
      const { kind, pattern } = kindAndPattern(values);
      const resource = await resolveResource(context, ref);
      const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id }).triggers.get());
      trigger = items.find(item => item.kind === kind && item.pattern === pattern);
      if (!trigger) throw new CliError(`No ${kind} trigger "${pattern}" on ${resource.slug}.`);
      triggerId = trigger.id;
    } else if (!isUuid(ref)) {
      throw usageError(`"${ref}" is not a trigger id: pass one from \`acorn trigger list\`, or --branch or --tag.`);
    }
    const accepted = await unwrap(client.api.v1.triggers({ triggerId }).delete());
    emit(
      context,
      { triggerId, ...(trigger ? { trigger } : {}), accepted },
      () => `Removed trigger ${trigger ? `${trigger.kind} ${trigger.pattern} ` : ""}(${triggerId}).\n`
    );
  },
};
