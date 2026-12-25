import type { Issue } from "@neotamia/ntacorn-contracts";
import { readFile } from "node:fs/promises";
import type { Command } from "../context";
import { CliError, usageError } from "../errors";
import { emit } from "../output";

function formatIssue(file: string, issue: Issue): string {
  const where = issue.line === undefined ? file : `${file}:${issue.line}`;
  const severity = issue.severity ?? "error";
  return `${where}: ${severity}: ${issue.path || "/"} ${issue.message} (${issue.code})`;
}

export const validate: Command = {
  name: "validate",
  usage: "acorn validate [paas.yaml]",
  summary: "Check a paas.yaml locally, without the API",
  async run(context) {
    const [file = "paas.yaml", ...extra] = context.args.positionals;
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      throw new CliError(`Cannot read ${file}.`);
    }
    let result: ReturnType<typeof context.io.parsePaasYaml>;
    try {
      result = context.io.parsePaasYaml(text);
    } catch {
      // project-config throws until lot E lands; its message is not meant for users.
      throw new CliError("The paas.yaml parser is not available in this build.");
    }
    const issues = result.ok ? [] : result.error;
    const valid = result.ok || !issues.some(issue => (issue.severity ?? "error") === "error");
    emit(context, { valid, ...(result.ok ? { config: result.value } : {}), issues }, () =>
      issues.length === 0
        ? `${file} is valid.\n`
        : `${issues.map(issue => formatIssue(file, issue)).join("\n")}\n${valid ? `${file} is valid.` : `${file} is invalid.`}\n`
    );
    return valid ? 0 : 1;
  },
};
