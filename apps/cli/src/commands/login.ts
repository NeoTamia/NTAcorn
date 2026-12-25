import { createApiClient } from "@neotamia/ntacorn-api-client";
import { readFile } from "node:fs/promises";
import { stringOption } from "../args";
import { normalizeUrl, writeConfig } from "../config";
import type { Command } from "../context";
import { CliError, describeError, usageError } from "../errors";
import { emit } from "../output";

async function readToken(path: string | undefined, readStdin: () => Promise<string>, stdinIsTty: boolean) {
  let text: string;
  if (path) {
    try {
      text = await readFile(path, "utf8");
    } catch {
      throw new CliError(`Cannot read the token file ${path}.`);
    }
  } else {
    // No --token option: a token on the command line would end up in the shell history and `ps`.
    if (stdinIsTty) throw usageError("Pass --token-file <file>, or pipe the token on standard input.");
    text = await readStdin();
  }
  const token = text.trim();
  if (!token) throw new CliError("The token is empty.");
  if (/\s/.test(token)) throw new CliError("The token must be a single line without spaces.");
  return token;
}

export const login: Command = {
  name: "login",
  usage: "acorn login --url <url> [--token-file <file>]",
  summary: "Check the administrator token and save it in ~/.acorn/config (mode 0600)",
  options: { url: { type: "string" }, "token-file": { type: "string" } },
  async run(context) {
    const { io, args } = context;
    const rawUrl = stringOption(args.values, "url") ?? io.env.ACORN_URL;
    if (!rawUrl) throw usageError("Missing --url <url>.");
    const url = normalizeUrl(rawUrl);
    const token = await readToken(stringOption(args.values, "token-file"), io.readStdin, io.stdinIsTty);

    // Any authenticated route proves the token. 501 still means the guard let the request through.
    const client = createApiClient(url, { token, fetcher: io.fetcher });
    const { error } = await client.api.v1.instance.settings.get();
    if (error && error.status !== 501) {
      if (error.status === 401) throw new CliError(`The API at ${url} refused this token.`);
      throw new CliError(`Unexpected answer from ${url}: ${describeError(error).message}`);
    }

    const path = await writeConfig(io.home, { url, token });
    emit(context, { url, configPath: path }, () => `Logged in to ${url} (saved in ${path}).\n`);
  },
};
