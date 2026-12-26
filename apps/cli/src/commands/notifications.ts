import { readFile } from "node:fs/promises";
import { unwrap } from "@neotamia/ntacorn-api-client";
import {
  DEPLOYMENT_STATUSES,
  NOTIFICATION_EVENTS,
  validateNotificationChannelSettings,
  type DeploymentStatus,
  type EnvironmentKind,
  type NotificationChannel,
  type NotificationChannelKind,
  type NotificationChannelSettings,
  type NotificationEvent,
  type NotificationFilter,
  type NotificationRule,
} from "@neotamia/ntacorn-contracts";
import { booleanOption, positionalArguments, stringOption, type OptionSpecs, type OptionValues } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { environmentOf, isUuid, resolveProject } from "../scope";

// Notification channels and rules (NTA-71, NTA-43, M5-H). Credentials (Pushover's token and user key,
// Apprise's stateless URLs) are read from files, never from the command line where `ps` and the shell
// history would show them; the API stores them encrypted and never returns them.

/** Settings flags shared by `channel add` and `channel update`. */
const SETTINGS_OPTIONS = {
  kind: { type: "string" },
  url: { type: "string" },
  key: { type: "string" },
  "urls-file": { type: "string" },
  tag: { type: "string" },
  "token-file": { type: "string" },
  "user-file": { type: "string" },
  device: { type: "string" },
  "api-url": { type: "string" },
} as const satisfies OptionSpecs;

const SETTINGS_FLAGS = Object.keys(SETTINGS_OPTIONS).filter(flag => flag !== "kind");

async function readSecretFile(path: string, what: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new CliError(`Cannot read the ${what} file ${path}.`);
  }
  return text.trim();
}

/** Apprise's stateless URLs, one per line; blank lines and `#` comments are skipped. */
async function readUrls(path: string): Promise<string[]> {
  const lines = (await readSecretFile(path, "Apprise URLs"))
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"));
  if (lines.length === 0) throw new CliError(`The Apprise URLs file ${path} holds no URL.`);
  return lines;
}

/** The settings the flags describe, for a channel of `kind`. */
async function settingsOf(values: OptionValues, kind: NotificationChannelKind): Promise<NotificationChannelSettings> {
  const option = (name: string) => stringOption(values, name);
  let settings: NotificationChannelSettings;
  if (kind === "apprise") {
    const url = option("url");
    if (!url) throw usageError("An Apprise channel needs --url <apprise-api URL>.");
    const key = option("key");
    const urlsFile = option("urls-file");
    if ((key === undefined) === (urlsFile === undefined))
      throw usageError("Pass exactly one of --key and --urls-file.");
    const tag = option("tag");
    settings = {
      kind,
      url,
      ...(key === undefined ? {} : { configKey: key }),
      ...(urlsFile === undefined ? {} : { urls: await readUrls(urlsFile) }),
      ...(tag === undefined ? {} : { tag }),
    };
  } else {
    const tokenFile = option("token-file");
    const userFile = option("user-file");
    if (!tokenFile || !userFile) throw usageError("A Pushover channel needs --token-file and --user-file.");
    const device = option("device");
    const apiUrl = option("api-url");
    settings = {
      kind,
      token: await readSecretFile(tokenFile, "Pushover token"),
      user: await readSecretFile(userFile, "Pushover user key"),
      ...(device === undefined ? {} : { device }),
      ...(apiUrl === undefined ? {} : { apiUrl }),
    };
  }
  const [problem] = validateNotificationChannelSettings(settings);
  if (problem) throw usageError(`${problem.message}.`);
  return settings;
}

function kindOption(values: OptionValues): NotificationChannelKind {
  const kind = stringOption(values, "kind");
  if (kind !== "apprise" && kind !== "pushover") throw usageError("--kind must be apprise or pushover.");
  return kind;
}

async function listChannels(context: Context): Promise<NotificationChannel[]> {
  const client = await context.client();
  return (await unwrap(client.api.v1["notification-channels"].get())).items;
}

/** A channel by id or name. */
async function resolveChannel(context: Context, ref: string): Promise<NotificationChannel> {
  const channel = (await listChannels(context)).find(item => item.id === ref || item.name === ref);
  if (!channel) throw new CliError(`Notification channel "${ref}" not found. Run \`acorn notify channel list\`.`);
  return channel;
}

const lastFailure = (channel: NotificationChannel) =>
  channel.lastFailedAt ? `${formatDate(channel.lastFailedAt)} ${channel.lastError ?? ""}`.trim() : "-";

export const notifyChannelList: Command = {
  name: "notify channel list",
  usage: "acorn notify channel list",
  summary: "List the notification channels with their last success and failure",
  async run(context) {
    const channels = await listChannels(context);
    emit(context, channels, () =>
      renderTable(
        ["NAME", "KIND", "ENABLED", "LAST SENT", "LAST FAILURE", "ID"],
        channels.map(channel => [
          channel.name,
          channel.kind,
          channel.enabled ? "yes" : "no",
          formatDate(channel.lastSentAt),
          lastFailure(channel),
          channel.id,
        ]),
        "No notification channel. Add one with `acorn notify channel add <name> --kind apprise|pushover ...`."
      )
    );
  },
};

export const notifyChannelAdd: Command = {
  name: "notify channel add",
  usage:
    "acorn notify channel add <name> --kind apprise --url <apprise-api URL> (--key <config key> | --urls-file <file>) [--tag <tag>]\n" +
    "       acorn notify channel add <name> --kind pushover --token-file <file> --user-file <file> [--device <name>] [--api-url <url>]\n" +
    "       [--disabled]",
  summary: "Add an Apprise or Pushover channel; its credentials are read from files",
  options: { ...SETTINGS_OPTIONS, disabled: { type: "boolean" } },
  async run(context) {
    const [name] = positionalArguments(context.args.positionals, ["name"]);
    const settings = await settingsOf(context.args.values, kindOption(context.args.values));
    const client = await context.client();
    const channel = await unwrap(
      client.api.v1["notification-channels"].post({
        name,
        settings,
        ...(booleanOption(context.args.values, "disabled") ? { enabled: false } : {}),
      })
    );
    emit(
      context,
      channel,
      () =>
        `Added ${channel.kind} channel ${channel.name} (${channel.id})${channel.enabled ? "" : ", disabled"}. ` +
        `Check it with \`acorn notify channel test ${channel.name}\`.\n`
    );
  },
};

export function describeChannel(channel: NotificationChannel): string {
  return renderFields([
    ["Name", channel.name],
    ["ID", channel.id],
    ["Kind", channel.kind],
    ["Enabled", channel.enabled ? "yes" : "no"],
    ["Last sent", formatDate(channel.lastSentAt)],
    ["Last failure", formatDate(channel.lastFailedAt)],
    ["Last error", channel.lastError ?? "-"],
    ["Created", formatDate(channel.createdAt)],
  ]);
}

export const notifyChannelShow: Command = {
  name: "notify channel show",
  usage: "acorn notify channel show <channel>",
  summary: "Show a notification channel, without its credentials",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["channel"]);
    const found = await resolveChannel(context, ref);
    const client = await context.client();
    const channel = await unwrap(client.api.v1["notification-channels"]({ channelId: found.id }).get());
    emit(context, channel, () => describeChannel(channel));
  },
};

export const notifyChannelUpdate: Command = {
  name: "notify channel update",
  usage:
    "acorn notify channel update <channel> [--name <name>] [--enable | --disable] [settings options of `notify channel add`]",
  summary: "Rename, enable, disable or reconfigure a channel (new settings replace the stored ones)",
  options: { ...SETTINGS_OPTIONS, name: { type: "string" }, enable: { type: "boolean" }, disable: { type: "boolean" } },
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["channel"]);
    const { values } = context.args;
    if (booleanOption(values, "enable") && booleanOption(values, "disable"))
      throw usageError("Pass --enable or --disable, not both.");
    const channel = await resolveChannel(context, ref);
    const reconfigure = SETTINGS_FLAGS.some(flag => values[flag] !== undefined);
    const kind = stringOption(values, "kind");
    if (kind !== undefined && kind !== channel.kind)
      throw usageError(`A ${channel.kind} channel stays ${channel.kind}: add a new channel instead.`);
    const name = stringOption(values, "name");
    const body = {
      ...(name === undefined ? {} : { name }),
      ...(booleanOption(values, "enable") ? { enabled: true } : {}),
      ...(booleanOption(values, "disable") ? { enabled: false } : {}),
      ...(reconfigure ? { settings: await settingsOf(values, channel.kind) } : {}),
    };
    if (Object.keys(body).length === 0)
      throw usageError("Nothing to update: pass --name, --enable, --disable or new settings.");
    const client = await context.client();
    const updated = await unwrap(client.api.v1["notification-channels"]({ channelId: channel.id }).patch(body));
    emit(context, updated, () => `Updated channel ${updated.name} (${updated.id}).\n`);
  },
};

export const notifyChannelRemove: Command = {
  name: "notify channel remove",
  usage: "acorn notify channel remove <channel>",
  summary: "Remove a notification channel and the rules that use it",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["channel"]);
    const channel = await resolveChannel(context, ref);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1["notification-channels"]({ channelId: channel.id }).delete());
    emit(context, { channel, accepted }, () => `Removed channel ${channel.name} (${channel.id}) and its rules.\n`);
  },
};

export const notifyChannelTest: Command = {
  name: "notify channel test",
  usage: "acorn notify channel test <channel>",
  summary: "Send a test notification through a channel at once",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["channel"]);
    const channel = await resolveChannel(context, ref);
    const client = await context.client();
    const result = await unwrap(client.api.v1["notification-channels"]({ channelId: channel.id }).test.post());
    emit(context, result, () =>
      result.ok
        ? `Sent a test notification through ${channel.name}.\n`
        : `The test notification through ${channel.name} failed: ${result.issues.map(entry => entry.message).join("; ")}\n`
    );
    return result.ok ? 0 : 1;
  },
};

// Rules: event, then filter, then channel (M5-H).

const RULE_OPTIONS = {
  channel: { type: "string" },
  event: { type: "string", multiple: true },
  "env-kind": { type: "string", multiple: true },
  environment: { type: "string", multiple: true },
  status: { type: "string", multiple: true },
} as const satisfies OptionSpecs;

const strings = (values: OptionValues, name: string): string[] => {
  const value = values[name];
  return Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];
};

function eventsOf(values: OptionValues): NotificationEvent[] | undefined {
  const events = strings(values, "event");
  if (events.length === 0) return undefined;
  for (const event of events)
    if (!(NOTIFICATION_EVENTS as readonly string[]).includes(event))
      throw usageError(`Unknown event "${event}": one of ${NOTIFICATION_EVENTS.join(", ")}.`);
  return [...new Set(events)] as NotificationEvent[];
}

/** The project of a rule: `--project` or ACORN_PROJECT; without either, the rule covers the organization. */
async function ruleProject(context: Context) {
  const wanted = stringOption(context.args.values, "project") ?? context.io.env.ACORN_PROJECT;
  return wanted ? resolveProject(context, wanted) : undefined;
}

/** The filter the flags describe, or undefined when none is given. */
async function filterOf(
  context: Context,
  project: { id: string; slug: string } | undefined
): Promise<NotificationFilter | undefined> {
  const { values } = context.args;
  const kinds = strings(values, "env-kind");
  for (const kind of kinds)
    if (kind !== "permanent" && kind !== "preview") throw usageError("--env-kind must be permanent or preview.");
  const statuses = strings(values, "status");
  for (const status of statuses)
    if (!(DEPLOYMENT_STATUSES as readonly string[]).includes(status))
      throw usageError(`Unknown deployment status "${status}".`);
  const environmentRefs = strings(values, "environment");
  if (environmentRefs.length > 0 && !project)
    throw usageError("--environment names environments of a project: pass --project <slug>.");
  const environmentIds: string[] = [];
  for (const ref of environmentRefs)
    environmentIds.push(project ? (await environmentOf(context, project, ref)).id : ref);
  const filter: NotificationFilter = {
    ...(kinds.length > 0 ? { environmentKinds: [...new Set(kinds)] as EnvironmentKind[] } : {}),
    ...(environmentIds.length > 0 ? { environmentIds: [...new Set(environmentIds)] } : {}),
    ...(statuses.length > 0 ? { statuses: [...new Set(statuses)] as DeploymentStatus[] } : {}),
  };
  return Object.keys(filter).length > 0 ? filter : undefined;
}

function describeFilter(filter: NotificationFilter): string {
  const parts = [
    filter.environmentKinds ? `kind=${filter.environmentKinds.join(",")}` : "",
    filter.environmentIds ? `environments=${filter.environmentIds.length}` : "",
    filter.resourceIds ? `resources=${filter.resourceIds.length}` : "",
    filter.statuses ? `status=${filter.statuses.join(",")}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : "-";
}

export const notifyRuleAdd: Command = {
  name: "notify rule add",
  usage:
    "acorn notify rule add --channel <channel> --event <event>... [--env-kind permanent|preview]... [--environment <env>]... [--status <status>]... [--disabled]",
  summary: "Send events to a channel: for the organization, or for one project with --project",
  options: { ...RULE_OPTIONS, disabled: { type: "boolean" } },
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const { values } = context.args;
    const channelRef = stringOption(values, "channel");
    if (!channelRef) throw usageError("Missing --channel <channel>.");
    const events = eventsOf(values);
    if (!events) throw usageError(`Pass at least one --event: ${NOTIFICATION_EVENTS.join(", ")}.`);
    const channel = await resolveChannel(context, channelRef);
    const project = await ruleProject(context);
    const filter = await filterOf(context, project);
    const body = {
      channelId: channel.id,
      events,
      ...(filter ? { filter } : {}),
      ...(booleanOption(values, "disabled") ? { enabled: false } : {}),
    };
    const client = await context.client();
    const rule = await unwrap(
      project
        ? client.api.v1.projects({ projectId: project.id })["notification-rules"].post(body)
        : client.api.v1["notification-rules"].post(body)
    );
    emit(
      context,
      rule,
      () =>
        `Added rule ${rule.id}: ${rule.events.join(", ")} of ${project ? `project ${project.slug}` : "the organization"} ` +
        `to ${channel.name}${rule.enabled ? "" : ", disabled"}.\n`
    );
  },
};

export const notifyRuleList: Command = {
  name: "notify rule list",
  usage: "acorn notify rule list [--project <project>]",
  summary: "List the notification rules of the organization, or of one project",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const project = await ruleProject(context);
    const client = await context.client();
    const [{ items }, channels] = await Promise.all([
      unwrap(
        project
          ? client.api.v1.projects({ projectId: project.id })["notification-rules"].get()
          : client.api.v1["notification-rules"].get()
      ),
      listChannels(context),
    ]);
    const channelName = (id: string) => channels.find(channel => channel.id === id)?.name ?? id;
    emit(context, items, () =>
      renderTable(
        ["SCOPE", "EVENTS", "FILTER", "CHANNEL", "ENABLED", "ID"],
        items.map((rule: NotificationRule) => [
          rule.projectId ? (project && rule.projectId === project.id ? project.slug : rule.projectId) : "organization",
          rule.events.join(","),
          describeFilter(rule.filter),
          channelName(rule.channelId),
          rule.enabled ? "yes" : "no",
          rule.id,
        ]),
        "No notification rule. Add one with `acorn notify rule add --channel <channel> --event deployment.failed`."
      )
    );
  },
};

function ruleId(context: Context): string {
  const [id] = positionalArguments(context.args.positionals, ["rule id"]);
  if (!isUuid(id)) throw usageError(`"${id}" is not a rule id: pass one from \`acorn notify rule list\`.`);
  return id;
}

export const notifyRuleUpdate: Command = {
  name: "notify rule update",
  usage:
    "acorn notify rule update <rule id> [--channel <channel>] [--event <event>]... [filter options of `notify rule add`] [--clear-filter] [--enable | --disable]",
  summary: "Change a rule's channel, events, filter or state (new events or filter replace the old ones)",
  options: {
    ...RULE_OPTIONS,
    "clear-filter": { type: "boolean" },
    enable: { type: "boolean" },
    disable: { type: "boolean" },
  },
  async run(context) {
    const id = ruleId(context);
    const { values } = context.args;
    if (booleanOption(values, "enable") && booleanOption(values, "disable"))
      throw usageError("Pass --enable or --disable, not both.");
    const client = await context.client();
    const channelRef = stringOption(values, "channel");
    const channel = channelRef ? await resolveChannel(context, channelRef) : undefined;
    const events = eventsOf(values);
    const project = await ruleProject(context);
    const filter = booleanOption(values, "clear-filter") ? {} : await filterOf(context, project);
    const body = {
      ...(channel ? { channelId: channel.id } : {}),
      ...(events ? { events } : {}),
      ...(filter ? { filter } : {}),
      ...(booleanOption(values, "enable") ? { enabled: true } : {}),
      ...(booleanOption(values, "disable") ? { enabled: false } : {}),
    };
    if (Object.keys(body).length === 0) throw usageError("Nothing to update.");
    const rule = await unwrap(client.api.v1["notification-rules"]({ ruleId: id }).patch(body));
    emit(
      context,
      rule,
      () => `Updated rule ${rule.id}: ${rule.events.join(", ")}, filter ${describeFilter(rule.filter)}.\n`
    );
  },
};

export const notifyRuleRemove: Command = {
  name: "notify rule remove",
  usage: "acorn notify rule remove <rule id>",
  summary: "Remove a notification rule",
  async run(context) {
    const id = ruleId(context);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1["notification-rules"]({ ruleId: id }).delete());
    emit(context, { ruleId: id, accepted }, () => `Removed rule ${id}.\n`);
  },
};

export const NOTIFICATION_COMMANDS: readonly Command[] = [
  notifyChannelList,
  notifyChannelAdd,
  notifyChannelShow,
  notifyChannelUpdate,
  notifyChannelRemove,
  notifyChannelTest,
  notifyRuleList,
  notifyRuleAdd,
  notifyRuleUpdate,
  notifyRuleRemove,
];
