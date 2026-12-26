import { hostname } from "node:os";
import { createApiClient } from "@neotamia/ntacorn-api-client";
import { readFile } from "node:fs/promises";
import { stringOption } from "../args";
import { normalizeUrl, writeConfig } from "../config";
import type { Command, Context } from "../context";
import { CliError, describeError, problemOf, usageError } from "../errors";
import { emit } from "../output";

async function readToken(path: string | undefined, readStdin: () => Promise<string>) {
  let text: string;
  if (path) {
    try {
      text = await readFile(path, "utf8");
    } catch {
      throw new CliError(`Cannot read the token file ${path}.`);
    }
  } else {
    text = await readStdin();
  }
  const token = text.trim();
  if (!token) throw new CliError("The token is empty.");
  if (/\s/.test(token)) throw new CliError("The token must be a single line without spaces.");
  return token;
}

/** An existing token (administrator or personal API token): any authenticated route proves it. */
async function loginWithToken(context: Context, url: string, token: string): Promise<void> {
  const { io } = context;
  // 501 still means the guard let the request through.
  const client = createApiClient(url, { token, fetcher: io.fetcher });
  const { error } = await client.api.v1.instance.settings.get();
  if (error && error.status !== 501 && error.status !== 403) {
    if (error.status === 401) throw new CliError(`The API at ${url} refused this token.`);
    throw new CliError(`Unexpected answer from ${url}: ${describeError(error).message}`);
  }
  const path = await writeConfig(io.home, { url, token });
  emit(context, { url, configPath: path }, () => `Logged in to ${url} (saved in ${path}).\n`);
}

/**
 * The device flow of M4-C: the API gives a short code, the user approves it in the UI (signed in
 * there, with its second factor), and the CLI receives a personal API token on its next poll.
 */
async function loginWithDevice(context: Context, url: string, clientName: string): Promise<void> {
  const { io } = context;
  const client = createApiClient(url, { fetcher: io.fetcher });
  const { data: device, error } = await client.api.v1.tokens.device.post({ clientName });
  if (error) {
    if (problemOf(error)?.status === 404)
      throw new CliError(`The API at ${url} has no device login. Use \`acorn login --token-file <file>\`.`);
    throw error;
  }
  // Instructions on stderr: stdout stays the result, JSON included.
  io.stderr(
    `To log in, open ${device.verificationUrl}\nand confirm the code ${device.userCode} (valid until ${device.expiresAt.toISOString()}).\nWaiting for the approval...\n`
  );
  const deadline = device.expiresAt.getTime();
  const intervalMs = Math.max(1, device.interval) * 1_000;
  while (io.now() < deadline + intervalMs) {
    // oxlint-disable-next-line no-await-in-loop -- one poll at a time, at the interval the API asks for
    await io.sleep(intervalMs);
    // oxlint-disable-next-line no-await-in-loop -- see above
    const { data, error: pollError } = await client.api.v1.tokens.device.token.post({ deviceCode: device.deviceCode });
    if (pollError) {
      if (problemOf(pollError)?.code === "TOKEN_EXPIRED")
        throw new CliError("The code expired before it was approved. Run `acorn login` again.");
      throw pollError;
    }
    if (data.status === "denied") throw new CliError("The login was denied in the NTAcorn UI.");
    if (data.status === "approved") {
      // oxlint-disable-next-line no-await-in-loop -- the loop ends here
      const path = await writeConfig(io.home, { url, token: data.secret });
      const expires = data.token.expiresAt ? `, expires ${data.token.expiresAt.toISOString()}` : "";
      emit(
        context,
        { url, configPath: path, token: { id: data.token.id, name: data.token.name, prefix: data.token.prefix } },
        () =>
          `Logged in to ${url} with the API token ${data.token.prefix}... (${data.token.name}${expires}), saved in ${path}.\n`
      );
      return;
    }
  }
  throw new CliError("The code expired before it was approved. Run `acorn login` again.");
}

export const login: Command = {
  name: "login",
  usage: "acorn login --url <url> [--device | --token-file <file>] [--name <name>]",
  summary:
    "Log in through the UI (device code) or with a token, and save it in ~/.acorn/config (mode 0600). A token on standard input is read too",
  options: {
    url: { type: "string" },
    "token-file": { type: "string" },
    device: { type: "boolean" },
    name: { type: "string" },
  },
  async run(context) {
    const { io, args } = context;
    const rawUrl = stringOption(args.values, "url") ?? io.env.ACORN_URL;
    if (!rawUrl) throw usageError("Missing --url <url>.");
    const url = normalizeUrl(rawUrl);
    const tokenFile = stringOption(args.values, "token-file");
    const device = args.values.device === true;
    if (device && tokenFile) throw usageError("Use either --device or --token-file.");
    // No --token option: a token on the command line would end up in the shell history and `ps`.
    // An interactive terminal gets the device flow; a token is piped or read from a file.
    if (device || (!tokenFile && io.stdinIsTty)) {
      const name = stringOption(args.values, "name") ?? `acorn on ${hostname()}`;
      return loginWithDevice(context, url, name.slice(0, 100));
    }
    return loginWithToken(context, url, await readToken(tokenFile, io.readStdin));
  },
};
