import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "./errors";

/** Content of `~/.acorn/config`, a JSON file readable by its owner only (mode 0600). */
export interface AcornConfig {
  url?: string;
  token?: string;
}

export interface Connection {
  url: string;
  token: string;
}

export const configDir = (home: string): string => join(home, ".acorn");
export const configPath = (home: string): string => join(configDir(home), "config");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export async function readConfig(home: string, warn: (text: string) => void = () => {}): Promise<AcornConfig> {
  const path = configPath(home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return {};
    throw new CliError(`Cannot read ${path}.`);
  }
  // The file holds a bearer token: say so when other users can read it, as ssh does for keys.
  if (((await stat(path)).mode & 0o077) !== 0)
    warn(`acorn: ${path} is readable by other users; run \`chmod 600 ${path}\`.\n`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`${path} is not valid JSON. Run \`acorn login\` again.`);
  }
  if (!isRecord(parsed)) throw new CliError(`${path} must hold a JSON object.`);
  const config: AcornConfig = {};
  if (typeof parsed.url === "string") config.url = parsed.url;
  if (typeof parsed.token === "string") config.token = parsed.token;
  return config;
}

/** Writes the file with mode 0600 in a 0700 directory, through a rename so a reader never sees half a file. */
export async function writeConfig(home: string, config: AcornConfig): Promise<string> {
  const dir = configDir(home);
  const path = configPath(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // `mode` only applies when the file is created; chmod covers a leftover temporary file.
  await chmod(temporary, 0o600);
  await rename(temporary, path);
  return path;
}

/** ACORN_URL and ACORN_TOKEN override the file, so scripts and CI need no config. */
export function resolveConnection(env: Record<string, string | undefined>, config: AcornConfig): Connection {
  const url = env.ACORN_URL || config.url;
  const token = env.ACORN_TOKEN || config.token;
  if (!url || !token)
    throw new CliError("Not logged in. Run `acorn login --url <url>` or set ACORN_URL and ACORN_TOKEN.");
  return { url: normalizeUrl(url), token };
}

export function normalizeUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliError(`Invalid URL: ${value}`, 2);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CliError("The URL must use http or https.", 2);
  if (url.username || url.password) throw new CliError("The URL must not carry credentials.", 2);
  return url.origin + url.pathname.replace(/\/+$/, "");
}
