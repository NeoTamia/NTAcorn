import { version } from "../package.json";
import { parseCommandArgs, splitCommand } from "./args";
import { BACKUP_SETTINGS_COMMANDS } from "./commands/backup-settings";
import { backupList, backupRestore, backupRun } from "./commands/backups";
import { deploy, logs, rollback, status } from "./commands/deployments";
import { domainCertificate, domainCertificatesCheck } from "./commands/certificates";
import { login } from "./commands/login";
import {
  envCreate,
  envList,
  envUpdate,
  projectCreate,
  projectInstallationsAllow,
  projectInstallationsDeny,
  projectInstallationsList,
  projectList,
  projectUpdate,
} from "./commands/projects";
import {
  domainAdd,
  domainList,
  resourceConfig,
  resourceCreate,
  resourceDelete,
  resourceRestart,
  resourceStop,
  varList,
  varSet,
} from "./commands/resources";
import {
  gitAppRemove,
  gitAppSetup,
  gitAppShow,
  gitRepos,
  resourceLink,
  resourceRepo,
  resourceUnlink,
} from "./commands/git";
import { NOTIFICATION_COMMANDS } from "./commands/notifications";
import { previewApprove, previewDestroy, previewList, previewPolicy } from "./commands/previews";
import {
  deploymentSecrets,
  providerAdd,
  providerBind,
  providerBindings,
  providerList,
  providerRemove,
  providerTest,
  providerUnbind,
  providerUpdate,
} from "./commands/secrets";
import { serverAdd, serverList, serverRemove, serverShow, serverToken } from "./commands/servers";
import { triggerAdd, triggerList, triggerRemove } from "./commands/triggers";
import { validate } from "./commands/validate";
import { createContext, type Command, type Io } from "./context";
import { describeError } from "./errors";

export const COMMANDS: readonly Command[] = [
  login,
  projectCreate,
  projectList,
  projectUpdate,
  projectInstallationsList,
  projectInstallationsAllow,
  projectInstallationsDeny,
  envCreate,
  envUpdate,
  envList,
  serverAdd,
  serverList,
  serverShow,
  serverRemove,
  serverToken,
  resourceCreate,
  resourceDelete,
  resourceRestart,
  resourceStop,
  resourceConfig,
  resourceLink,
  resourceUnlink,
  resourceRepo,
  gitAppSetup,
  gitAppShow,
  gitAppRemove,
  gitRepos,
  triggerAdd,
  triggerList,
  triggerRemove,
  previewPolicy,
  previewList,
  previewApprove,
  previewDestroy,
  domainAdd,
  domainList,
  domainCertificate,
  domainCertificatesCheck,
  varSet,
  varList,
  providerAdd,
  providerUpdate,
  providerList,
  providerTest,
  providerRemove,
  providerBind,
  providerBindings,
  providerUnbind,
  deploymentSecrets,
  deploy,
  status,
  logs,
  rollback,
  validate,
  ...NOTIFICATION_COMMANDS,
  backupRun,
  backupList,
  backupRestore,
  ...BACKUP_SETTINGS_COMMANDS,
];

const byName = new Map(COMMANDS.map(command => [command.name, command]));
/** `git app setup` has three words. */
const MAX_COMMAND_WORDS = Math.max(...COMMANDS.map(command => command.name.split(" ").length));

const GLOBAL_HELP = `Global options:
  --json               Print JSON instead of text
  -p, --project <ref>  Project slug or id (default: ACORN_PROJECT, else the only project)
  -e, --env <ref>      Environment slug or id (default: ACORN_ENV, else production)
  -h, --help           Show help

ACORN_URL and ACORN_TOKEN override ~/.acorn/config.
`;

export function helpText(): string {
  const width = Math.max(...COMMANDS.map(command => command.name.length));
  const lines = COMMANDS.map(command => `  ${command.name.padEnd(width)}  ${command.summary}`);
  return `acorn ${version}, the NTAcorn command line\n\nUsage: acorn <command> [options]\n\nCommands:\n${lines.join("\n")}\n\n${GLOBAL_HELP}`;
}

const commandHelp = (command: Command): string => `Usage: ${command.usage}\n\n${command.summary}.\n\n${GLOBAL_HELP}`;

/** Runs one invocation and returns its exit code. Never throws. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    io.stdout(helpText());
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    io.stdout(`${version}\n`);
    return 0;
  }
  const split = splitCommand(argv, words => byName.has(words.join(" ")), MAX_COMMAND_WORDS);
  const command = split.unknown ? undefined : byName.get(split.words.join(" "));
  if (!command) {
    const typed = split.words.join(" ");
    io.stderr(`acorn: unknown command${typed ? ` "${typed}"` : ""}. Run \`acorn --help\`.\n`);
    return 2;
  }
  try {
    const args = parseCommandArgs(split.rest, command.options ?? {});
    if (args.values.help === true) {
      io.stdout(commandHelp(command));
      return 0;
    }
    return (await command.run(createContext(io, args))) ?? 0;
  } catch (error) {
    const { message, exitCode } = describeError(error);
    io.stderr(`acorn: ${message}\n`);
    if (exitCode === 2) io.stderr(`Usage: ${command.usage}\n`);
    return exitCode;
  }
}
