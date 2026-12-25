import { parseArgs } from "node:util";
import { usageError } from "./errors";

export interface OptionSpec {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
}
export type OptionSpecs = Record<string, OptionSpec>;

export type OptionValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

export interface ParsedArgs {
  values: OptionValues;
  positionals: string[];
}

/** Options every command accepts. */
export const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  project: { type: "string", short: "p" },
  env: { type: "string", short: "e" },
  help: { type: "boolean", short: "h" },
} as const satisfies OptionSpecs;

/**
 * Splits argv into the command words and the rest. Global options may come before the command
 * (`acorn --json project list`), so the values of the global string options are skipped.
 */
export function splitCommand(argv: readonly string[], isCommand: (words: string[]) => boolean, maxWords = 2) {
  const valued = new Set<string>();
  for (const [name, spec] of Object.entries(GLOBAL_OPTIONS as OptionSpecs)) {
    if (spec.type !== "string") continue;
    valued.add(`--${name}`);
    if (spec.short) valued.add(`-${spec.short}`);
  }
  const words: { word: string; index: number }[] = [];
  for (let index = 0; index < argv.length && words.length < maxWords; index++) {
    const token = argv[index] as string;
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (valued.has(token)) index++;
      continue;
    }
    words.push({ word: token, index });
  }
  // Longest match first: "project create" before a hypothetical "project".
  for (let count = words.length; count > 0; count--) {
    const candidate = words.slice(0, count);
    if (isCommand(candidate.map(entry => entry.word))) {
      const indexes = new Set(candidate.map(entry => entry.index));
      return { words: candidate.map(entry => entry.word), rest: argv.filter((_, index) => !indexes.has(index)) };
    }
  }
  return { words: words.map(entry => entry.word), rest: [] as string[], unknown: true as const };
}

export function parseCommandArgs(rest: readonly string[], options: OptionSpecs): ParsedArgs {
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      options: { ...GLOBAL_OPTIONS, ...options },
      allowPositionals: true,
      strict: true,
    });
    return { values, positionals };
  } catch (error) {
    // parseArgs messages only quote the offending option, so they are safe to print.
    throw usageError(error instanceof Error ? error.message : "Invalid arguments");
  }
}

export function stringOption(values: OptionValues, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

export function booleanOption(values: OptionValues, name: string): boolean {
  return values[name] === true;
}

export function integerOption(values: OptionValues, name: string, min: number, max: number): number | undefined {
  const value = stringOption(values, name);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max)
    throw usageError(`--${name} must be an integer between ${min} and ${max}`);
  return number;
}

/**
 * The positional arguments named in `required`, refusing missing ones and more than `optional`
 * extra ones (read from `positionals` by the caller). The names label the usage error.
 */
export function positionalArguments<const Required extends readonly string[]>(
  positionals: readonly string[],
  required: Required,
  optional = 0
): { [Index in keyof Required]: string } {
  required.forEach((name, index) => {
    if (positionals[index] === undefined) throw usageError(`Missing <${name}>.`);
  });
  const limit = required.length + optional;
  if (positionals.length > limit) throw usageError(`Unexpected argument: ${positionals[limit]}`);
  // The loop above guarantees one string per required name.
  return positionals.slice(0, required.length) as unknown as { [Index in keyof Required]: string };
}
