import { createApiClient, type ApiClient } from "@neotamia/ntacorn-api-client";
import type { Issue, PaasConfigV1, Result } from "@neotamia/ntacorn-contracts";
import type { OptionSpecs, ParsedArgs } from "./args";
import { readConfig, resolveConnection, type AcornConfig } from "./config";

/** Everything the CLI touches outside its own code, so tests run without the real HOME or network. */
export interface Io {
  env: Record<string, string | undefined>;
  home: string;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Whole standard input, for `acorn login` without --token-file. */
  readStdin(): Promise<string>;
  stdinIsTty: boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  fetcher?: typeof fetch | undefined;
  /** paas.yaml parser of project-config (lot E), injected for the tests. */
  parsePaasYaml(text: string): Result<PaasConfigV1, Issue[]>;
}

export interface Context {
  io: Io;
  args: ParsedArgs;
  json: boolean;
  config(): Promise<AcornConfig>;
  client(): Promise<ApiClient>;
}

export interface Command {
  /** Command words, e.g. "project create". */
  name: string;
  usage: string;
  summary: string;
  options?: OptionSpecs;
  /** Returns the exit code; undefined means 0. */
  run(context: Context): Promise<number | void>;
}

export function createContext(io: Io, args: ParsedArgs): Context {
  let config: Promise<AcornConfig> | undefined;
  const loadConfig = () => (config ??= readConfig(io.home, text => io.stderr(text)));
  return {
    io,
    args,
    json: args.values.json === true,
    config: loadConfig,
    async client() {
      const { url, token } = resolveConnection(io.env, await loadConfig());
      return createApiClient(url, { token, fetcher: io.fetcher });
    },
  };
}
